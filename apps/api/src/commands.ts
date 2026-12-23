import { z } from "zod";

/**
 * Shared scene-command contract. The web app imports the types from this file;
 * the API validates every model response against the schemas.
 * Names are always the exact, untouched raw Z-Anatomy node names.
 */

export const VIEW_PRESETS = ["anterior", "posterior", "left", "right", "superior", "inferior"] as const;
export const viewPresetSchema = z.enum(VIEW_PRESETS);
export type ViewPreset = z.infer<typeof viewPresetSchema>;

/**
 * Upper bound of the names one command (and one scene-state list) may carry. It exceeds the number of mesh
 * nodes of the Z-Anatomy model, so a whole anatomical group always fits in one command.
 */
export const MAX_NAMES_PER_COMMAND = 3000;

const namesSchema = z.array(z.string().min(1)).min(1).max(MAX_NAMES_PER_COMMAND);

export const sceneCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("focus"), names: namesSchema }),
  z.object({ type: z.literal("isolate"), names: namesSchema }),
  z.object({ type: z.literal("fade_others"), names: namesSchema }),
  z.object({ type: z.literal("hide"), names: namesSchema }),
  z.object({ type: z.literal("show"), names: namesSchema }),
  z.object({ type: z.literal("show_all") }),
  z.object({ type: z.literal("reset_camera") }),
  z.object({ type: z.literal("set_view"), preset: viewPresetSchema }),
]);
export type SceneCommand = z.infer<typeof sceneCommandSchema>;

type NamedSceneCommand = Extract<SceneCommand, { names: string[] }>;

export function hasNames(command: SceneCommand): command is NamedSceneCommand {
  return "names" in command;
}

export type NamedCommandType = NamedSceneCommand["type"];

/**
 * Commands carrying `names` under the per-command limit. `show` / `hide` only add to the scene, so a longer
 * list is split over several commands. The other commands replace the previous selection: splitting them
 * would keep only the last chunk, so they carry the first `MAX_NAMES_PER_COMMAND` names, in order.
 */
export function namedCommands(type: NamedCommandType, names: readonly string[]): SceneCommand[] {
  if (names.length === 0) return [];
  if (type !== "show" && type !== "hide") return [{ type, names: names.slice(0, MAX_NAMES_PER_COMMAND) }];
  const commands: SceneCommand[] = [];
  for (let start = 0; start < names.length; start += MAX_NAMES_PER_COMMAND) {
    commands.push({ type, names: names.slice(start, start + MAX_NAMES_PER_COMMAND) });
  }
  return commands;
}

/** Strict shape the model must answer with. */
export const assistantOutputSchema = z.object({
  reply: z.string(),
  commands: z.array(sceneCommandSchema).max(20).default([]),
});
export type AssistantOutput = z.infer<typeof assistantOutputSchema>;

export const sceneStateSchema = z.object({
  selectedNames: z.array(z.string()).max(MAX_NAMES_PER_COMMAND).optional(),
  isolatedNames: z.array(z.string()).max(MAX_NAMES_PER_COMMAND).optional(),
  hiddenNames: z.array(z.string()).max(MAX_NAMES_PER_COMMAND).optional(),
  faded: z.boolean().optional(),
  viewPreset: z.string().max(40).optional(),
});
export type ChatSceneState = z.infer<typeof sceneStateSchema>;

export const chatRequestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(8000) }))
    .max(30)
    .optional(),
  sceneState: sceneStateSchema.optional(),
});
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export interface ChatResponse {
  reply: string;
  commands: SceneCommand[];
  matchedRawNames: string[];
  unmatchedNames: string[];
  modelError?: string;
}

export interface ResolvedCommands {
  commands: SceneCommand[];
  matchedNames: string[];
  unmatchedNames: string[];
}

/**
 * Keeps only names that exist verbatim in the catalog. Names that do not exist are
 * reported in `unmatchedNames` and never invented or "corrected". A command whose
 * names are all unmatched is dropped.
 */
export function resolveCommands(commands: readonly SceneCommand[], knownNames: ReadonlySet<string>): ResolvedCommands {
  const resolved: SceneCommand[] = [];
  const matched = new Set<string>();
  const unmatched = new Set<string>();

  for (const command of commands) {
    if (!hasNames(command)) {
      resolved.push(command);
      continue;
    }
    const kept: string[] = [];
    for (const name of new Set(command.names)) {
      if (knownNames.has(name)) {
        kept.push(name);
        matched.add(name);
      } else {
        unmatched.add(name);
      }
    }
    if (kept.length > 0) {
      resolved.push({ ...command, names: kept });
    }
  }

  return { commands: resolved, matchedNames: [...matched], unmatchedNames: [...unmatched] };
}
