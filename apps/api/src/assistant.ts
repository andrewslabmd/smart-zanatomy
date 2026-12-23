import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  assistantOutputSchema,
  resolveCommands,
  type AssistantOutput,
  type ChatRequest,
  type ChatResponse,
} from "./commands.js";
import type { Catalog } from "./glbCatalog.js";
import { classifyLateralityToken } from "./knowledge/laterality.js";
import { filterBySide } from "./knowledge/rawNames.js";
import { buildKnowledgeIndex, resolveQuery, type KnowledgeIndex, type Resolution } from "./knowledge/resolver.js";
import { foldText } from "./knowledge/text.js";

/** Sends a prompt to the model over stdin and resolves with the model's text answer. */
export type ClaudeRunner = (prompt: string) => Promise<string>;

export const CLAUDE_ARGS = ["-p", "--output-format", "json", "--no-session-persistence", "--max-turns", "1"] as const;
const CLAUDE_TIMEOUT_MS = 120_000;
const MAX_CLI_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CANDIDATES = 80;
const MAX_RESOLVED_CANDIDATES = 60;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "show", "hide", "isolate", "focus", "fade", "everything", "except", "all",
  "only", "others", "other", "please", "can", "you", "what", "where", "how", "does", "this", "that", "from",
  "about", "tell", "view", "them", "are", "its", "structure", "structures", "zoom", "display",
]);

/**
 * Meaningful lower-case terms: accents folded, length >= 3, de-duplicated, stop words removed,
 * simple plural stems added. Side words ("left", "right", "both", ...) are laterality, not terms:
 * they are parsed by the knowledge layer instead.
 */
export function extractTerms(message: string): string[] {
  const terms = new Set<string>();
  for (const word of foldText(message).split(/[^a-z0-9]+/)) {
    if (word.length < 3 || STOP_WORDS.has(word) || classifyLateralityToken(word) !== null) continue;
    terms.add(word);
    if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) {
      terms.add(word.slice(0, -1));
    }
  }
  return [...terms];
}

/** One line of resolver evidence for the prompt: what the user's words were read as. */
function describeResolution(resolution: Resolution | undefined): string[] {
  if (resolution === undefined || (resolution.mentions.length === 0 && resolution.laterality === null)) return [];
  const mentions = resolution.mentions.map((mention) => ({
    text: mention.text,
    structures: mention.concepts.slice(0, 5),
    side: mention.laterality,
  }));
  return [
    `PARSED_LATERALITY: ${JSON.stringify(resolution.laterality)} (left/right limit names to .l/.r or unsided structures; "both" keeps .l and .r)`,
    `PARSED_MENTIONS: ${JSON.stringify(mentions)}`,
  ];
}

export function buildPrompt(request: ChatRequest, candidateNames: readonly string[], resolution?: Resolution): string {
  const history = (request.history ?? []).slice(-10).map((turn) => `${turn.role.toUpperCase()}: ${turn.content}`);
  return [
    "You are Atlas, an anatomy assistant embedded in a 3D viewer that shows the untouched Z-Anatomy model.",
    'Answer with ONLY one strict JSON object, no prose and no code fences: {"reply": string, "commands": SceneCommand[]}.',
    "SceneCommand is exactly one of:",
    '  {"type":"focus","names":string[]}        frame and highlight structures',
    '  {"type":"isolate","names":string[]}      show only these structures',
    '  {"type":"fade_others","names":string[]}  keep these opaque and fade everything else',
    '  {"type":"hide","names":string[]}',
    '  {"type":"show","names":string[]}',
    '  {"type":"show_all"}',
    '  {"type":"reset_camera"}',
    '  {"type":"set_view","preset":"anterior"|"posterior"|"left"|"right"|"superior"|"inferior"}',
    "Rules:",
    "- Every entry in \"names\" must be copied character-for-character from CANDIDATE_RAW_NAMES. Never invent, translate, normalise or edit a name; suffixes such as .l, .r, .s, .g, .t are part of the raw name.",
    "- If nothing in CANDIDATE_RAW_NAMES fits the request, say so in the reply and return no commands for it.",
    "- Questions that do not ask to change the view get \"commands\": [].",
    "- \"reply\" is a concise, accurate plain-text answer (at most about 120 words).",
    "",
    `CANDIDATE_RAW_NAMES: ${JSON.stringify(candidateNames)}`,
    ...describeResolution(resolution),
    `CURRENT_SCENE: ${JSON.stringify(request.sceneState ?? {})}`,
    history.length > 0 ? `CONVERSATION:\n${history.join("\n")}` : "CONVERSATION: (none)",
    `USER: ${request.message}`,
  ].join("\n");
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) {
    return trimmed;
  }
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline === -1) {
    return trimmed;
  }
  const header = trimmed.slice(3, firstNewline).trim().toLowerCase();
  if (header !== "" && header !== "json") {
    return trimmed;
  }
  return trimmed.slice(firstNewline + 1, trimmed.length - 3).trim();
}

/** Parses the first JSON object found in a model answer. */
export function extractJsonObject(text: string): unknown {
  const cleaned = stripCodeFence(text);
  try {
    return JSON.parse(cleaned) as unknown;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) {
      throw new Error("Model answer did not contain a JSON object");
    }
    return JSON.parse(cleaned.slice(start, end + 1)) as unknown;
  }
}

const envelopeSchema = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
});

/** Extracts the model text from the `claude -p --output-format json` envelope. */
export function parseClaudeEnvelope(stdout: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("claude CLI returned non-JSON output");
  }
  const envelope = envelopeSchema.parse(parsed);
  if (envelope.is_error || envelope.result === undefined) {
    throw new Error(envelope.result ?? `claude CLI reported an error (${envelope.subtype ?? "unknown"})`);
  }
  return envelope.result;
}

function resolveClaudeBinary(): string {
  const candidates = [
    join(homedir(), ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    "/usr/bin/claude",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("claude CLI binary not found in standard install locations");
}

/** Runs the local `claude` CLI. The prompt goes over stdin; no shell is involved. */
export const runClaude: ClaudeRunner = (prompt) =>
  new Promise<string>((resolve, reject) => {
    let claudeBin: string;
    try {
      claudeBin = resolveClaudeBinary();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const child = spawn(claudeBin, [...CLAUDE_ARGS], { stdio: ["pipe", "pipe", "pipe"], cwd: tmpdir() });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error(`claude CLI timed out after ${CLAUDE_TIMEOUT_MS / 1000}s`)));
    }, CLAUDE_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_CLI_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish(() => reject(new Error("claude CLI output was too large")));
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          new Error(error.code === "ENOENT" ? "claude CLI not found on PATH" : `Could not start claude CLI: ${error.message}`),
        ),
      );
    });
    child.on("close", (code) => {
      finish(() => {
        if (code !== 0 && stdout.trim() === "") {
          reject(new Error(`claude CLI exited with code ${code ?? "unknown"}: ${stderr.trim() || "no output"}`));
          return;
        }
        try {
          resolve(parseClaudeEnvelope(stdout));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });

    child.stdin.on("error", () => {
      /* the close/error handlers report the failure */
    });
    child.stdin.end(prompt);
  });

export interface ChatOutcome {
  status: number;
  body: ChatResponse;
}

function failure(status: number, modelError: string): ChatOutcome {
  return { status, body: { reply: "", commands: [], matchedRawNames: [], unmatchedNames: [], modelError } };
}

const defaultIndexes = new WeakMap<Catalog, KnowledgeIndex>();

/** Knowledge index for a catalog when none was supplied: lay synonyms, fuzzy and laterality only. */
function indexFor(catalog: Catalog): KnowledgeIndex {
  let index = defaultIndexes.get(catalog);
  if (index === undefined) {
    index = buildKnowledgeIndex(catalog.names);
    defaultIndexes.set(catalog, index);
  }
  return index;
}

/**
 * Candidate raw names for a message: alias-resolved structures first (multilingual, synonyms,
 * typos, laterality), then plain substring candidates for the remaining terms. Every name is an
 * exact catalog name.
 */
export function gatherCandidates(
  message: string,
  catalog: Catalog,
  index: KnowledgeIndex,
): { names: string[]; resolution: Resolution } {
  const resolution = resolveQuery(index, message, { stopWords: STOP_WORDS });
  const names = new Set<string>(resolution.rawNames.slice(0, MAX_RESOLVED_CANDIDATES));
  const side = resolution.laterality === "left" || resolution.laterality === "right" ? resolution.laterality : null;
  const termNames = catalog.candidates(extractTerms(message), MAX_CANDIDATES).map((item) => item.name);
  for (const name of filterBySide(termNames, side)) {
    if (names.size >= MAX_CANDIDATES) break;
    names.add(name);
  }
  return { names: [...names], resolution };
}

export async function handleChat(
  request: ChatRequest,
  catalog: Catalog,
  runner: ClaudeRunner,
  knowledge?: KnowledgeIndex,
): Promise<ChatOutcome> {
  const gathered = gatherCandidates(request.message, catalog, knowledge ?? indexFor(catalog));
  const candidateNames = new Set(gathered.names);
  // Names already selected in the scene stay available so "hide it" style requests work.
  for (const name of request.sceneState?.selectedNames ?? []) {
    if (catalog.names.has(name)) candidateNames.add(name);
  }

  let answer: string;
  try {
    answer = await runner(buildPrompt(request, [...candidateNames], gathered.resolution));
  } catch (error) {
    return failure(502, error instanceof Error ? error.message : "Assistant request failed");
  }

  let output: AssistantOutput;
  try {
    output = assistantOutputSchema.parse(extractJsonObject(answer));
  } catch {
    return failure(502, "The assistant returned an invalid response");
  }

  const resolved = resolveCommands(output.commands, catalog.names);
  return {
    status: 200,
    body: {
      reply: output.reply,
      commands: resolved.commands,
      matchedRawNames: resolved.matchedNames,
      unmatchedNames: resolved.unmatchedNames,
    },
  };
}
