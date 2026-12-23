import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  assistantOutputSchema,
  hasNames,
  resolveCommands,
  type AssistantOutput,
  type ChatRequest,
  type ChatResponse,
  type SceneCommand,
} from "./commands.js";
import { groundedNames, planAliasCommand, planDeterministicCommand, restrictToGrounded } from "./deterministicCommand.js";
import type { Catalog, CatalogItem } from "./glbCatalog.js";
import { loadAliasIndex } from "./knowledge/aliasIndex.js";
import { resolveAliasItems } from "./knowledge/aliasResolver.js";
import { analyseQuery, isNonEntityWord, normalizeText } from "./queryAnalysis.js";

/** Sends a prompt to the model over stdin and resolves with the model's text answer. */
export type ClaudeRunner = (prompt: string) => Promise<string>;

export const CLAUDE_ARGS = [
  "-p",
  "--model",
  "sonnet",
  "--output-format",
  "json",
  "--no-session-persistence",
  "--max-turns",
  "1",
] as const;
const CLAUDE_TIMEOUT_MS = 120_000;
const MAX_CLI_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CANDIDATES = 80;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "show", "hide", "isolate", "focus", "fade", "everything", "except", "all",
  "only", "others", "other", "please", "can", "you", "what", "where", "how", "does", "this", "that", "from",
  "about", "tell", "view", "them", "are", "its", "structure", "structures", "zoom", "display",
]);

/** Meaningful lower-case terms: length >= 3, de-duplicated, stop words removed, simple plural stems added. */
export function extractTerms(message: string): string[] {
  const terms = new Set<string>();
  for (const word of normalizeText(message).split(/[^a-z0-9]+/)) {
    if (word.length < 3 || STOP_WORDS.has(word) || isNonEntityWord(word)) continue;
    terms.add(word);
    if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) {
      terms.add(word.slice(0, -1));
    }
  }
  return [...terms];
}

export function buildPrompt(request: ChatRequest, candidateNames: readonly string[]): string {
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
    "- When the user asks to show, focus, find, locate, \"where is\", muestra, montre, zeige or mostra an internal or anatomical structure or group (heart, brain, skull, lungs, liver, femur, brachial plexus, IVC), emit {\"type\":\"fade_others\",\"names\":[...]} followed by {\"type\":\"focus\",\"names\":[...]}: the structures stay opaque and the surrounding skin and muscles turn translucent. Never use opaque \"show\" + \"focus\" for this, it hides internal targets behind outer muscles.",
    "- Use \"isolate\" only when the user explicitly asks to isolate, show only, aisla, isole or isoliere.",
    "- If nothing in CANDIDATE_RAW_NAMES fits the request, say so in the reply and return no commands for it.",
    "- Questions that do not ask to change the view get \"commands\": [].",
    "- \"reply\" is a concise, accurate plain-text answer (at most about 120 words).",
    "",
    `CANDIDATE_RAW_NAMES: ${JSON.stringify(candidateNames)}`,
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

/** Phrase-aware candidates (language and laterality aware) first, then the plain per-term candidates. */
export function gatherCandidates(message: string, catalog: Catalog): CatalogItem[] {
  const analysis = analyseQuery(message);
  const picked = new Map<string, CatalogItem>();
  for (const item of catalog.candidatesForPhrases(analysis.phrases, MAX_CANDIDATES)) picked.set(item.name, item);
  // Aliases (other languages, lay synonyms, misspellings) with their laterality resolved.
  for (const item of resolveAliasItems(message, catalog, loadAliasIndex()).items) {
    if (picked.size >= MAX_CANDIDATES) break;
    picked.set(item.name, item);
  }
  for (const item of catalog.candidates(extractTerms(message), MAX_CANDIDATES)) {
    if (picked.size >= MAX_CANDIDATES) break;
    picked.set(item.name, item);
  }
  return [...picked.values()];
}

function namesOf(commands: readonly SceneCommand[]): string[] {
  const names = new Set<string>();
  for (const command of commands) {
    if (hasNames(command)) for (const name of command.names) names.add(name);
  }
  return [...names];
}

export async function handleChat(request: ChatRequest, catalog: Catalog, runner: ClaudeRunner): Promise<ChatOutcome> {
  const candidates = gatherCandidates(request.message, catalog);
  const candidateNames = new Set(candidates.map((item) => item.name));
  // Names already selected in the scene stay available so "hide it" style requests work.
  for (const name of request.sceneState?.selectedNames ?? []) {
    if (catalog.names.has(name)) candidateNames.add(name);
  }

  let answer: string;
  try {
    answer = await runner(buildPrompt(request, [...candidateNames]));
  } catch (error) {
    return failure(502, error instanceof Error ? error.message : "Assistant request failed");
  }

  let output: AssistantOutput;
  try {
    output = assistantOutputSchema.parse(extractJsonObject(answer));
  } catch {
    return failure(502, "The assistant returned an invalid response");
  }

  const analysis = analyseQuery(request.message);
  const resolved = resolveCommands(output.commands, catalog.names);
  if (resolved.commands.length === 0) {
    // The model produced nothing usable (no command, or only invented names): fall back to the catalog.
    const plan = planDeterministicCommand(analysis, catalog) ?? planAliasCommand(analysis, request.message, catalog, loadAliasIndex());
    if (plan !== null && plan.commands.every(hasNames)) {
      return {
        status: 200,
        body: {
          reply: plan.reply,
          commands: plan.commands,
          matchedRawNames: namesOf(plan.commands),
          unmatchedNames: resolved.unmatchedNames,
        },
      };
    }
  }
  // When every entity of the request resolves in the catalog, the model may not select more than that.
  const grounded = groundedNames(analysis, catalog);
  const commands = grounded === null ? resolved.commands : restrictToGrounded(resolved.commands, grounded);
  return {
    status: 200,
    body: {
      reply: output.reply,
      commands,
      matchedRawNames: grounded === null ? resolved.matchedNames : namesOf(commands),
      unmatchedNames: resolved.unmatchedNames,
    },
  };
}
