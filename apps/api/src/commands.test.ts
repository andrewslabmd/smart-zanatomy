import { describe, expect, it } from "vitest";
import { assistantOutputSchema, chatRequestSchema, MAX_COMMAND_NAMES, resolveCommands, sceneCommandSchema } from "./commands.js";

const known = new Set(["Femur.l", "Femur.r", "Skull.s"]);

describe("sceneCommandSchema", () => {
  it.each([
    { type: "focus", names: ["Femur.l"] },
    { type: "isolate", names: ["Femur.l"] },
    { type: "fade_others", names: ["Femur.l"] },
    { type: "hide", names: ["Femur.l"] },
    { type: "show", names: ["Femur.l"] },
    { type: "show_all" },
    { type: "reset_camera" },
    { type: "set_view", preset: "anterior" },
  ])("accepts %j", (command) => {
    expect(sceneCommandSchema.safeParse(command).success).toBe(true);
  });

  it.each([
    { type: "focus" },
    { type: "focus", names: [] },
    { type: "focus", names: [""] },
    { type: "set_view", preset: "diagonal" },
    { type: "set_view" },
    { type: "delete_everything" },
  ])("rejects %j", (command) => {
    expect(sceneCommandSchema.safeParse(command).success).toBe(false);
  });
});

describe("assistantOutputSchema", () => {
  it("defaults commands to an empty list", () => {
    expect(assistantOutputSchema.parse({ reply: "hi" })).toEqual({ reply: "hi", commands: [] });
  });

  it("rejects a missing reply", () => {
    expect(assistantOutputSchema.safeParse({ commands: [] }).success).toBe(false);
  });
});

describe("chatRequestSchema", () => {
  it("requires a non-empty message", () => {
    expect(chatRequestSchema.safeParse({ message: "   " }).success).toBe(false);
    expect(chatRequestSchema.safeParse({}).success).toBe(false);
  });

  it("validates history roles", () => {
    expect(chatRequestSchema.safeParse({ message: "x", history: [{ role: "system", content: "y" }] }).success).toBe(false);
    expect(chatRequestSchema.safeParse({ message: "x", history: [{ role: "user", content: "y" }] }).success).toBe(true);
  });
});

describe("resolveCommands", () => {
  it("keeps exact names and reports unmatched ones without inventing names", () => {
    const result = resolveCommands(
      [
        { type: "isolate", names: ["Femur.l", "femur.l", "Femur.x"] },
        { type: "show_all" },
      ],
      known,
    );
    expect(result.commands).toEqual([{ type: "isolate", names: ["Femur.l"] }, { type: "show_all" }]);
    expect(result.matchedNames).toEqual(["Femur.l"]);
    expect(result.unmatchedNames).toEqual(["femur.l", "Femur.x"]);
  });

  it("drops a command whose names are all unmatched", () => {
    const result = resolveCommands([{ type: "hide", names: ["Nope"] }], known);
    expect(result.commands).toEqual([]);
    expect(result.unmatchedNames).toEqual(["Nope"]);
  });

  it("accepts commands beyond the old 500-name limit and chunks show/hide above the new one", () => {
    const many = Array.from({ length: MAX_COMMAND_NAMES + 10 }, (_, i) => `Muscle ${i}.s`);
    const all = new Set(many);
    expect(sceneCommandSchema.safeParse({ type: "isolate", names: many.slice(0, 900) }).success).toBe(true);
    expect(sceneCommandSchema.safeParse({ type: "isolate", names: many }).success).toBe(false);
    const hidden = resolveCommands([{ type: "hide", names: many.slice(0, 900) }], all);
    expect(hidden.commands).toHaveLength(1);
    const chunked = resolveCommands([{ type: "hide", names: [...many, ...many] }], all);
    expect(chunked.commands.length).toBe(2);
    for (const command of chunked.commands) expect(sceneCommandSchema.safeParse(command).success).toBe(true);
    expect(chunked.matchedNames).toHaveLength(many.length);
    const isolated = resolveCommands([{ type: "isolate", names: many }], all);
    expect(isolated.commands).toHaveLength(1);
    expect(sceneCommandSchema.safeParse(isolated.commands[0]).success).toBe(true);
  });

  it("de-duplicates names across commands", () => {
    const result = resolveCommands(
      [
        { type: "focus", names: ["Skull.s", "Skull.s"] },
        { type: "hide", names: ["Skull.s"] },
      ],
      known,
    );
    expect(result.matchedNames).toEqual(["Skull.s"]);
    expect(result.commands[0]).toEqual({ type: "focus", names: ["Skull.s"] });
  });
});
