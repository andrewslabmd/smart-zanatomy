import { z } from "zod";
import {
  defaultKnowledge,
  handleChat,
  resolveRequestGroups,
  type ChatOutcome,
  type ClaudeRunner,
  type Knowledge,
} from "./assistant.js";
import { hasNames, type ChatSceneState, type SceneCommand, type ViewPreset } from "./commands.js";
import { planAliasCommand, planDeterministicCommand, withCorticalContext, withSideView } from "./deterministicCommand.js";
import type { Catalog } from "./glbCatalog.js";
import { analyseQuery, normalizeText } from "./queryAnalysis.js";

export const DEFAULT_REALTIME_MODEL = "gpt-realtime";
export const DEFAULT_REALTIME_VOICE = "marin";
export const REALTIME_CLIENT_SECRETS_URL = "https://api.openai.com/v1/realtime/client_secrets";

export const VOICE_INSTRUCTIONS = [
  "You are Atlas, a concise voice assistant embedded in a 3D Z-Anatomy viewer.",
  "ALWAYS call the control_anatomy_scene tool first whenever the user asks to show, isolate, focus, fade others, hide, show all, reset, or change the camera view for any anatomical structure, organ, bone, muscle, vessel, nerve or region. Pass the user's request as given.",
  "After the tool answers, speak out loud in 1-2 short, natural sentences. Speak in English by default, and only switch to Spanish if the user clearly speaks Spanish. Never switch to French or any other language. Never read lists of raw names.",
].join(" ");

export const VOICE_TOOL = {
  type: "function",
  name: "control_anatomy_scene",
  description:
    "Control the 3D Z-Anatomy scene (show, isolate, focus, fade everything except, hide, show all, reset camera, set view) using natural language in any language.",
  parameters: {
    type: "object",
    properties: {
      request: { type: "string", description: "The user's anatomy viewing request." },
    },
    required: ["request"],
  },
} as const;

export interface RealtimeVoiceOptions {
  model?: string;
  voice?: string;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

export interface RealtimeVoiceSession {
  clientSecret: string;
  expiresAt: number | null;
  model: string;
}

const clientSecretSchema = z.object({ value: z.string().min(1), expires_at: z.number().optional() });

/** Mints an ephemeral client secret on the OpenAI Realtime GA endpoint. Errors never carry the key or the secret. */
export async function createRealtimeVoiceSession(
  apiKey: string,
  options: RealtimeVoiceOptions = {},
): Promise<RealtimeVoiceSession> {
  const model = options.model?.trim() || DEFAULT_REALTIME_MODEL;
  const voice = options.voice?.trim() || DEFAULT_REALTIME_VOICE;
  const doFetch = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await doFetch(REALTIME_CLIENT_SECRETS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        session: {
          type: "realtime",
          model,
          audio: {
            input: {
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 500,
                interrupt_response: false,
              },
            },
            output: { voice },
          },
          instructions: VOICE_INSTRUCTIONS,
          tools: [VOICE_TOOL],
          tool_choice: "auto",
        },
      }),
    });
  } catch {
    throw new Error("Could not reach the OpenAI Realtime service");
  }
  if (!response.ok) {
    throw new Error(`OpenAI Realtime session request failed (HTTP ${response.status})`);
  }

  const parsed = clientSecretSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new Error("OpenAI Realtime returned an unexpected session response");
  }
  return { clientSecret: parsed.data.value, expiresAt: parsed.data.expires_at ?? null, model };
}

export interface SimpleViewCommand {
  reply: string;
  commands: SceneCommand[];
}

const RESET_PHRASES = new Set([
  "show all",
  "show everything",
  "reset",
  "reset view",
  "reset camera",
  "reset the view",
  "reset the camera",
  "muestra todo",
  "mostrar todo",
]);

const VIEW_WORDS: Record<string, ViewPreset> = {
  anterior: "anterior",
  front: "anterior",
  posterior: "posterior",
  back: "posterior",
  left: "left",
  right: "right",
  superior: "superior",
  top: "superior",
  inferior: "inferior",
  bottom: "inferior",
};

const VIEW_PATTERN = new RegExp(
  `^(?:(?:set|show|go to|switch to|change to|give me|see)\\s+)?(?:the\\s+|a\\s+)?(${Object.keys(VIEW_WORDS).join("|")})(\\s+view)?$`,
);

function simplifyRequest(requestText: string): string {
  return normalizeText(requestText)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^please /, "")
    .replace(/ please$/, "");
}

/** Instant global commands (reset, show all, camera presets) that need no anatomy resolution. */
export function parseSimpleViewCommand(requestText: string): SimpleViewCommand | null {
  const text = simplifyRequest(requestText);
  if (RESET_PHRASES.has(text)) {
    return { reply: "Showing everything and resetting the camera.", commands: [{ type: "show_all" }, { type: "reset_camera" }] };
  }
  const match = VIEW_PATTERN.exec(text);
  const word = match?.[1];
  if (word === undefined) return null;
  const preset = VIEW_WORDS[word];
  // A bare "left" or "right" is a side of a structure, not a camera request.
  if (preset === undefined || (match?.[2] === undefined && (preset === "left" || preset === "right"))) return null;
  return { reply: `Switching to the ${preset} view.`, commands: [{ type: "set_view", preset }] };
}

function namesOfCommands(commands: readonly SceneCommand[]): string[] {
  const names = new Set<string>();
  for (const command of commands) {
    if (hasNames(command)) for (const name of command.names) names.add(name);
  }
  return [...names];
}

/** The fast deterministic / knowledge path (groups, catalog, aliases): no language-model round trip. */
function planFastCommand(requestText: string, catalog: Catalog, knowledge: Knowledge): SimpleViewCommand | null {
  const analysis = analyseQuery(requestText);
  const groups = resolveRequestGroups(analysis, catalog, knowledge);
  const plan =
    planDeterministicCommand(analysis, catalog, groups) ??
    planAliasCommand(analysis, requestText, catalog, knowledge.aliases);
  if (plan === null || !plan.commands.every(hasNames)) return null;
  return { reply: plan.reply, commands: withCorticalContext(withSideView(plan.commands, analysis), catalog) };
}

/**
 * Resolves a spoken scene request: instant view commands first, then the deterministic knowledge path,
 * and only when both find nothing the same assistant pipeline as `/api/assistant/chat`.
 */
export async function handleVoiceCommand(
  requestText: string,
  sceneState: ChatSceneState | undefined,
  catalog: Catalog,
  runner: ClaudeRunner,
  knowledge: Knowledge = defaultKnowledge(),
): Promise<ChatOutcome> {
  const fast = parseSimpleViewCommand(requestText) ?? planFastCommand(requestText, catalog, knowledge);
  if (fast !== null) {
    return {
      status: 200,
      body: {
        reply: fast.reply,
        commands: fast.commands,
        matchedRawNames: namesOfCommands(fast.commands),
        unmatchedNames: [],
      },
    };
  }
  return handleChat({ message: requestText, sceneState }, catalog, runner, knowledge);
}
