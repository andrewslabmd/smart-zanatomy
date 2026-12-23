import { describe, expect, it } from "vitest";
import {
  applyCommand,
  applyCommands,
  boundsCenter,
  boundsRadius,
  computeCameraGoal,
  createVisibilityResolver,
  describeCommand,
  describeSelection,
  easeInOutCubic,
  fitDistance,
  initialSceneState,
  MIN_APPARENT_PIXELS,
  minimumInflation,
  presetDirection,
  selectNames,
  toApiSceneState,
  unionBounds,
  worldPerPixel,
  type Bounds,
} from "./sceneState";

describe("applyCommand", () => {
  it("focus selects, un-hides and requests a framing move", () => {
    const hidden = applyCommand(initialSceneState, { type: "hide", names: ["Femur.l"] });
    const state = applyCommand(hidden, { type: "focus", names: ["Femur.l"] });
    expect(state.selectedNames).toEqual(["Femur.l"]);
    expect(state.hiddenNames).toEqual([]);
    expect(state.camera).toMatchObject({ id: 1, target: { kind: "frame", names: ["Femur.l"] }, immediate: false });
  });

  it("isolate hides everything else and frames the kept names", () => {
    const state = applyCommand(initialSceneState, { type: "isolate", names: ["Skull.s", "Mandible.s"] });
    const visibility = createVisibilityResolver(state);
    expect(visibility("Skull.s")).toBe("visible");
    expect(visibility("Heart.t")).toBe("hidden");
    expect(state.camera?.target).toEqual({ kind: "frame", names: ["Skull.s", "Mandible.s"] });
  });

  it("isolate and fade_others replace a stale selection with the kept names", () => {
    for (const type of ["isolate", "fade_others"] as const) {
      const stale = selectNames(initialSceneState, ["Femur.l"]);
      const state = applyCommand(stale, { type, names: ["Heart.t", "Heart.t", "Aorta.t"] });
      expect(state.selectedNames).toEqual(["Heart.t", "Aorta.t"]);
    }
  });

  it("fade_others keeps names opaque, fades the rest and frames the kept names", () => {
    const state = applyCommand(initialSceneState, { type: "fade_others", names: ["Femur.l"] });
    const visibility = createVisibilityResolver(state);
    expect(visibility("Femur.l")).toBe("visible");
    expect(visibility("Heart.t")).toBe("faded");
    expect(state.camera?.target).toEqual({ kind: "frame", names: ["Femur.l"] });
  });

  it("hide wins over isolation and drops the name from the selection", () => {
    let state = selectNames(initialSceneState, ["Femur.l"]);
    state = applyCommand(state, { type: "isolate", names: ["Femur.l", "Femur.r"] });
    state = applyCommand(state, { type: "hide", names: ["Femur.l"] });
    const visibility = createVisibilityResolver(state);
    expect(visibility("Femur.l")).toBe("hidden");
    expect(visibility("Femur.r")).toBe("visible");
    expect(state.selectedNames).toEqual(["Femur.r"]);
  });

  it("show brings a hidden name back, even inside an isolation", () => {
    let state = applyCommand(initialSceneState, { type: "isolate", names: ["Femur.l"] });
    state = applyCommand(state, { type: "show", names: ["Heart.t"] });
    const visibility = createVisibilityResolver(state);
    expect(visibility("Heart.t")).toBe("visible");
    expect(visibility("Liver.t")).toBe("hidden");
  });

  it("show_all clears hidden, isolated and faded state but keeps the selection", () => {
    let state = selectNames(initialSceneState, ["Femur.l"]);
    state = applyCommands(state, [
      { type: "hide", names: ["Heart.t"] },
      { type: "fade_others", names: ["Femur.l"] },
      { type: "show_all" },
    ]);
    const visibility = createVisibilityResolver(state);
    expect(visibility("Heart.t")).toBe("visible");
    expect(visibility("Liver.t")).toBe("visible");
    expect(state.selectedNames).toEqual(["Femur.l"]);
  });

  it("show_all after isolation or fade resets the camera and keeps the selection", () => {
    for (const type of ["isolate", "fade_others"] as const) {
      let state = selectNames(initialSceneState, ["Femur.l"]);
      state = applyCommand(state, { type, names: ["Femur.l"] });
      const before = state.camera?.id ?? 0;
      state = applyCommand(state, { type: "show_all" });
      expect(state.camera?.target).toEqual({ kind: "reset" });
      expect(state.camera?.id).toBe(before + 1);
      expect(state.selectedNames).toEqual(["Femur.l"]);
      expect(state.othersMode).toBe("visible");
    }
  });

  it("show_all while already visible leaves the camera unchanged", () => {
    const before = applyCommand(initialSceneState, { type: "set_view", preset: "left" });
    const after = applyCommand(before, { type: "show_all" });
    expect(after.camera).toBe(before.camera);
    expect(applyCommand(initialSceneState, { type: "show_all" }).camera).toBeNull();
  });

  it("reset_camera clears selection and view preset", () => {
    let state = applyCommands(initialSceneState, [
      { type: "focus", names: ["Femur.l"] },
      { type: "set_view", preset: "left" },
    ]);
    expect(state.viewPreset).toBe("left");
    state = applyCommand(state, { type: "reset_camera" });
    expect(state.selectedNames).toEqual([]);
    expect(state.viewPreset).toBeNull();
    expect(state.camera?.target).toEqual({ kind: "reset" });
  });

  it("increments the camera request id for every camera move", () => {
    const state = applyCommands(initialSceneState, [
      { type: "set_view", preset: "posterior" },
      { type: "set_view", preset: "superior" },
    ]);
    expect(state.camera?.id).toBe(2);
    expect(state.camera?.target).toEqual({ kind: "preset", preset: "superior" });
  });
});

describe("api scene state and labels", () => {
  it("maps state to the chat request shape", () => {
    const state = applyCommands(initialSceneState, [
      { type: "isolate", names: ["Skull.s"] },
      { type: "hide", names: ["Mandible.s"] },
      { type: "set_view", preset: "anterior" },
    ]);
    expect(toApiSceneState(state)).toEqual({
      selectedNames: ["Skull.s"],
      isolatedNames: ["Skull.s"],
      hiddenNames: ["Mandible.s"],
      faded: false,
      viewPreset: "anterior",
    });
    expect(toApiSceneState(applyCommand(initialSceneState, { type: "fade_others", names: ["a"] })).faded).toBe(true);
  });

  it("spells out a pair in the selection pill and counts longer selections", () => {
    expect(describeSelection(["Femur.l"])).toEqual({ label: "Femur.l", extra: 0 });
    expect(describeSelection(["Anterior segment of eyeball.l", "Posterior segment of eyeball.l"])).toEqual({
      label: "Anterior segment of eyeball.l · Posterior segment of eyeball.l",
      extra: 0,
    });
    expect(describeSelection(["Femur.l", "Femur.r", "Patella.l"])).toEqual({ label: "Femur.l", extra: 2 });
    expect(describeSelection([])).toEqual({ label: "", extra: 0 });
  });

  it("describes commands for pills", () => {
    expect(describeCommand({ type: "isolate", names: ["Femur.l", "Femur.r", "Patella.l"] })).toBe("Isolate · Femur.l +2");
    expect(describeCommand({ type: "hide", names: ["Heart.t"] })).toBe("Hide · Heart.t");
    expect(describeCommand({ type: "set_view", preset: "left" })).toBe("View · left");
    expect(describeCommand({ type: "show_all" })).toBe("Show all");
  });
});

describe("minimum apparent thickness", () => {
  it("measures the size of a pixel from the camera distance", () => {
    const pixel = worldPerPixel(2, 35, 600);
    expect(pixel).toBeCloseTo((2 * 2 * Math.tan((17.5 * Math.PI) / 180)) / 600, 10);
    expect(worldPerPixel(4, 35, 600)).toBeCloseTo(pixel * 2, 10);
    expect(worldPerPixel(0, 35, 600)).toBe(0);
    expect(worldPerPixel(2, 35, 0)).toBe(0);
  });

  it("thickens a sub-pixel structure up to the minimum and leaves a thick one alone", () => {
    const pixel = 0.0024;
    const thin = 0.0014;
    const inflated = minimumInflation(thin, pixel);
    expect(inflated).toBeGreaterThan(0);
    expect(thin + 2 * inflated).toBeCloseTo(MIN_APPARENT_PIXELS * pixel, 10);
    expect(minimumInflation(0.01, pixel)).toBe(0);
    expect(minimumInflation(MIN_APPARENT_PIXELS * pixel, pixel)).toBe(0);
  });

  it("inflates less the closer the camera gets, and never for unusable input", () => {
    expect(minimumInflation(0.0014, 0.0012)).toBeLessThan(minimumInflation(0.0014, 0.0024));
    expect(minimumInflation(Number.NaN, 0.0024)).toBe(0);
    expect(minimumInflation(0.0014, 0)).toBe(0);
    expect(minimumInflation(0.0014, Number.NaN)).toBe(0);
    expect(minimumInflation(-1, 0.0024)).toBeCloseTo(MIN_APPARENT_PIXELS * 0.0012, 10);
  });
});

describe("camera helpers", () => {
  const box: Bounds = { min: [-1, 0, -0.5], max: [1, 2, 0.5] };

  it("computes union bounds, center and radius", () => {
    const union = unionBounds([box, { min: [0, -1, 0], max: [3, 1, 1] }]);
    expect(union).toEqual({ min: [-1, -1, -0.5], max: [3, 2, 1] });
    expect(unionBounds([])).toBeNull();
    expect(boundsCenter(box)).toEqual([0, 1, 0]);
    expect(boundsRadius(box)).toBeCloseTo(Math.hypot(2, 2, 1) / 2);
  });

  it("returns unit preset directions facing each side", () => {
    for (const preset of ["anterior", "posterior", "left", "right", "superior", "inferior"] as const) {
      const [x, y, z] = presetDirection(preset);
      expect(Math.hypot(x, y, z)).toBeCloseTo(1);
    }
    expect(presetDirection("anterior")).toEqual([0, 0, 1]);
    expect(presetDirection("posterior")).toEqual([0, 0, -1]);
    expect(presetDirection("superior")[1]).toBeGreaterThan(0.99);
    expect(presetDirection("inferior")[1]).toBeLessThan(-0.99);
  });

  it("fits bigger structures farther away and narrow viewports farther still", () => {
    expect(fitDistance(2, 35, 1.5)).toBeGreaterThan(fitDistance(1, 35, 1.5));
    expect(fitDistance(1, 35, 0.5)).toBeGreaterThan(fitDistance(1, 35, 1.5));
  });

  it("places the camera on the requested side, looking at the box center", () => {
    const goal = computeCameraGoal(box, presetDirection("left"), 35, 1.6);
    expect(goal.target).toEqual([0, 1, 0]);
    expect(goal.position[0]).toBeGreaterThan(1);
    expect(goal.position[1]).toBeCloseTo(1);
    expect(goal.position[2]).toBeCloseTo(0);
  });

  it("keeps the framing clear of an overlay along the bottom edge", () => {
    const plain = computeCameraGoal(box, presetDirection("anterior"), 35, 1.6);
    const inset = computeCameraGoal(box, presetDirection("anterior"), 35, 1.6, 0.25);
    // Looks below the structure so that it sits in the visible part, and backs off to still fit that part.
    expect(inset.target[1]).toBeLessThan(plain.target[1]);
    expect(inset.target[0]).toBeCloseTo(plain.target[0]);
    expect(inset.position[2] - inset.target[2]).toBeGreaterThan(plain.position[2] - plain.target[2]);
    // The structure's centre lands at the middle of the visible area: a quarter of the half-height above the view centre.
    const distance = inset.position[2] - inset.target[2];
    const halfExtent = distance * Math.tan((35 * Math.PI) / 360);
    expect((plain.target[1] - inset.target[1]) / halfExtent).toBeCloseTo(0.25);
  });

  it("ignores a missing or absurd inset and copes with a view straight down", () => {
    const plain = computeCameraGoal(box, presetDirection("left"), 35, 1.6);
    expect(computeCameraGoal(box, presetDirection("left"), 35, 1.6, Number.NaN)).toEqual(plain);
    expect(computeCameraGoal(box, presetDirection("left"), 35, 1.6, -1)).toEqual(plain);
    const capped = computeCameraGoal(box, presetDirection("left"), 35, 1.6, 5);
    expect(Number.isFinite(capped.position[0])).toBe(true);
    for (const preset of ["superior", "inferior"] as const) {
      const goal = computeCameraGoal(box, presetDirection(preset), 35, 1.6, 0.25);
      expect([...goal.position, ...goal.target].every(Number.isFinite)).toBe(true);
      expect(goal.target[1]).toBeCloseTo(1);
    }
  });

  it("eases between 0 and 1", () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.5)).toBeCloseTo(0.5);
    expect(easeInOutCubic(2)).toBe(1);
  });
});
