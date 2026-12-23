import type { SceneCommand, ViewPreset } from "../../api/src/commands";

export type { SceneCommand, ViewPreset };

/** Pure scene logic: no three.js here, so it is unit-testable in plain Node. */

export type Vec3 = readonly [number, number, number];

export interface Bounds {
  min: Vec3;
  max: Vec3;
}

export type OthersMode = "visible" | "isolate" | "fade";
export type Visibility = "visible" | "faded" | "hidden";

export type CameraTarget =
  | { kind: "reset" }
  | { kind: "preset"; preset: ViewPreset }
  | { kind: "frame"; names: readonly string[] };

export interface CameraRequest {
  id: number;
  target: CameraTarget;
  /** Jump instead of animating (used for the initial framing). */
  immediate: boolean;
}

export interface SceneState {
  /** Highlighted structures (exact raw node names). */
  selectedNames: readonly string[];
  /** Structures kept opaque while the others are isolated or faded. */
  keepNames: readonly string[];
  othersMode: OthersMode;
  hiddenNames: readonly string[];
  viewPreset: ViewPreset | null;
  camera: CameraRequest | null;
}

export const initialSceneState: SceneState = {
  selectedNames: [],
  keepNames: [],
  othersMode: "visible",
  hiddenNames: [],
  viewPreset: null,
  camera: null,
};

const unique = (names: readonly string[]): string[] => [...new Set(names)];

function without(names: readonly string[], remove: readonly string[]): string[] {
  const drop = new Set(remove);
  return names.filter((name) => !drop.has(name));
}

export function requestCamera(state: SceneState, target: CameraTarget, immediate = false): SceneState {
  return { ...state, camera: { id: (state.camera?.id ?? 0) + 1, target, immediate } };
}

/** Un-hides names; while isolating or fading they also join the kept set so they are really visible. */
function reveal(state: SceneState, names: readonly string[]): SceneState {
  return {
    ...state,
    hiddenNames: without(state.hiddenNames, names),
    keepNames: state.othersMode === "visible" ? state.keepNames : unique([...state.keepNames, ...names]),
  };
}

export function selectNames(state: SceneState, names: readonly string[]): SceneState {
  return { ...state, selectedNames: unique(names) };
}

export function applyCommand(state: SceneState, command: SceneCommand): SceneState {
  switch (command.type) {
    case "focus":
      return requestCamera({ ...reveal(state, command.names), selectedNames: unique(command.names) }, {
        kind: "frame",
        names: command.names,
      });
    case "isolate":
      return requestCamera(
        {
          ...state,
          othersMode: "isolate",
          selectedNames: unique(command.names),
          keepNames: unique(command.names),
          hiddenNames: without(state.hiddenNames, command.names),
        },
        { kind: "frame", names: command.names },
      );
    case "fade_others":
      return requestCamera(
        {
          ...state,
          othersMode: "fade",
          selectedNames: unique(command.names),
          keepNames: unique(command.names),
          hiddenNames: without(state.hiddenNames, command.names),
        },
        { kind: "frame", names: command.names },
      );
    case "hide":
      return {
        ...state,
        hiddenNames: unique([...state.hiddenNames, ...command.names]),
        selectedNames: without(state.selectedNames, command.names),
      };
    case "show":
      return reveal(state, command.names);
    case "show_all": {
      const next: SceneState = { ...state, hiddenNames: [], keepNames: [], othersMode: "visible" };
      // Leaving an isolation/fade returns the orbit target to the whole body; otherwise the camera stays put.
      return state.othersMode !== "visible" ? requestCamera(next, { kind: "reset" }) : next;
    }
    case "reset_camera":
      return requestCamera({ ...state, selectedNames: [], viewPreset: null }, { kind: "reset" });
    case "set_view":
      return requestCamera({ ...state, viewPreset: command.preset }, { kind: "preset", preset: command.preset });
    default: {
      const unreachable: never = command;
      return unreachable;
    }
  }
}

export function applyCommands(state: SceneState, commands: readonly SceneCommand[]): SceneState {
  return commands.reduce((current, command) => applyCommand(current, command), state);
}

export function createVisibilityResolver(state: SceneState): (name: string) => Visibility {
  const hidden = new Set(state.hiddenNames);
  const keep = new Set(state.keepNames);
  const { othersMode } = state;
  return (name) => {
    if (hidden.has(name)) return "hidden";
    if (othersMode === "visible" || keep.has(name)) return "visible";
    return othersMode === "isolate" ? "hidden" : "faded";
  };
}

const API_NAME_LIMIT = 200;

/** Scene state in the shape accepted by `POST /api/assistant/chat`. */
export function toApiSceneState(state: SceneState): {
  selectedNames: string[];
  isolatedNames: string[];
  hiddenNames: string[];
  faded: boolean;
  viewPreset?: string;
} {
  return {
    selectedNames: state.selectedNames.slice(0, API_NAME_LIMIT),
    isolatedNames: state.othersMode === "isolate" ? state.keepNames.slice(0, API_NAME_LIMIT) : [],
    hiddenNames: state.hiddenNames.slice(0, API_NAME_LIMIT),
    faded: state.othersMode === "fade",
    ...(state.viewPreset ? { viewPreset: state.viewPreset } : {}),
  };
}

const NAMED_LABELS = {
  focus: "Focus",
  isolate: "Isolate",
  fade_others: "Fade others",
  hide: "Hide",
  show: "Show",
} as const;

/** Most names the selection pill spells out; longer selections show the first name and a count. */
const SELECTION_PILL_NAMES = 2;

/** What the selection pill shows: a pair is spelled out in full so both structures can be read at a glance. */
export function describeSelection(names: readonly string[]): { label: string; extra: number } {
  if (names.length <= SELECTION_PILL_NAMES) return { label: names.join(" · "), extra: 0 };
  return { label: names[0] ?? "", extra: names.length - 1 };
}

/** Short label for a command pill, e.g. `Isolate · Femur.l +2`. */
export function describeCommand(command: SceneCommand): string {
  switch (command.type) {
    case "show_all":
      return "Show all";
    case "reset_camera":
      return "Reset view";
    case "set_view":
      return `View · ${command.preset}`;
    default: {
      const [first = "", ...rest] = command.names;
      return `${NAMED_LABELS[command.type]} · ${first}${rest.length > 0 ? ` +${rest.length}` : ""}`;
    }
  }
}

// ---------------------------------------------------------------------------
// Camera helpers
// ---------------------------------------------------------------------------

const DEFAULT_MARGIN = 1.2;
const POLE_EPSILON = 0.001;

export function normalize(v: Vec3): Vec3 {
  const length = Math.hypot(v[0], v[1], v[2]);
  return length === 0 ? [0, 0, 1] : [v[0] / length, v[1] / length, v[2] / length];
}

/**
 * Direction from the model towards the camera. The Z-Anatomy export faces +Z (anterior);
 * the patient's left therefore appears on +X when looking at the anterior view.
 */
export function presetDirection(preset: ViewPreset): Vec3 {
  switch (preset) {
    case "anterior":
      return [0, 0, 1];
    case "posterior":
      return [0, 0, -1];
    case "left":
      return [1, 0, 0];
    case "right":
      return [-1, 0, 0];
    case "superior":
      return normalize([0, 1, POLE_EPSILON]);
    case "inferior":
      return normalize([0, -1, POLE_EPSILON]);
  }
}

export function unionBounds(list: readonly Bounds[]): Bounds | null {
  const first = list[0];
  if (!first) return null;
  const min: [number, number, number] = [...first.min];
  const max: [number, number, number] = [...first.max];
  for (const bounds of list) {
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis] ?? 0, bounds.min[axis] ?? 0);
      max[axis] = Math.max(max[axis] ?? 0, bounds.max[axis] ?? 0);
    }
  }
  return { min, max };
}

export function boundsCenter(bounds: Bounds): Vec3 {
  return [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
}

/** Radius of the sphere enclosing the box. */
export function boundsRadius(bounds: Bounds): number {
  return Math.hypot(
    bounds.max[0] - bounds.min[0],
    bounds.max[1] - bounds.min[1],
    bounds.max[2] - bounds.min[2],
  ) / 2;
}

/** Camera distance at which a sphere of `radius` fits the narrower field of view. */
export function fitDistance(radius: number, fovDegrees: number, aspect: number, margin = DEFAULT_MARGIN): number {
  const halfVertical = (fovDegrees * Math.PI) / 360;
  const halfHorizontal = Math.atan(Math.tan(halfVertical) * aspect);
  return (Math.max(radius, 1e-4) / Math.sin(Math.min(halfVertical, halfHorizontal))) * margin;
}

export interface CameraGoal {
  position: Vec3;
  target: Vec3;
}

/** Largest share of the viewport height an overlay at the bottom may take away from the framing. */
const MAX_BOTTOM_INSET = 0.45;

/** Screen-up direction of a camera looking along `-direction` with the world's +Y as its up hint. */
function screenUp(unit: Vec3): Vec3 {
  const along = unit[1];
  const up: Vec3 = [-unit[0] * along, 1 - unit[1] * along, -unit[2] * along];
  return Math.hypot(...up) < 1e-3 ? [0, 0, -Math.sign(along || 1)] : normalize(up);
}

/**
 * Camera that frames `bounds` seen from `direction`. `bottomInset` is the share (0..1) of the viewport height
 * covered by an overlay along its bottom edge (the chat composer): the structure is fitted into, and centred
 * on, the part of the viewport that stays visible above it.
 */
export function computeCameraGoal(
  bounds: Bounds,
  direction: Vec3,
  fovDegrees: number,
  aspect: number,
  bottomInset = 0,
): CameraGoal {
  const center = boundsCenter(bounds);
  const unit = normalize(direction);
  const inset = Math.min(MAX_BOTTOM_INSET, Math.max(0, Number.isFinite(bottomInset) ? bottomInset : 0));
  const distance = fitDistance(boundsRadius(bounds), fovDegrees, aspect) / (1 - inset);
  // Looking slightly below the structure lifts it into the visible part of the viewport.
  const lift = inset * distance * Math.tan((fovDegrees * Math.PI) / 360);
  const up = screenUp(unit);
  const target: Vec3 = [center[0] - up[0] * lift, center[1] - up[1] * lift, center[2] - up[2] * lift];
  return {
    target,
    position: [target[0] + unit[0] * distance, target[1] + unit[1] * distance, target[2] + unit[2] * distance],
  };
}

/** Smallest apparent diameter (px) a highlighted structure is drawn with, so hair-thin nerves and vessels stay continuous lines. */
export const MIN_APPARENT_PIXELS = 2;

/** World-space size of one screen pixel at `distance` from a perspective camera. */
export function worldPerPixel(distance: number, fovDegrees: number, viewportHeightPx: number): number {
  if (!(distance > 0) || !(viewportHeightPx > 0)) return 0;
  return (2 * distance * Math.tan((fovDegrees * Math.PI) / 360)) / viewportHeightPx;
}

/**
 * Distance (world units) a surface of a structure `thickness` thick is pushed outwards along its normals so
 * that it spans at least `minPixels` on screen. Zero for a structure that is already thick enough: only
 * sub-pixel structures change, and never by more than what brings them up to the minimum.
 */
export function minimumInflation(
  thickness: number,
  pixelSize: number,
  minPixels = MIN_APPARENT_PIXELS,
): number {
  if (!Number.isFinite(thickness) || !Number.isFinite(pixelSize) || pixelSize <= 0) return 0;
  return Math.max(0, (minPixels * pixelSize - Math.max(0, thickness)) / 2);
}

export function easeInOutCubic(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
