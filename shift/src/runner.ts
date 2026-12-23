import { existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@future-agi/omega-core";
import { CommandSubagentRunner, createShellSubagentProfile, type SubagentRunResult } from "@future-agi/omega-core/subagents";
import { z } from "zod";
import { backoffDelayMs, buildSafeEnv, detectTransientError, sleep, type BackoffOptions, type TransientKind } from "./safety.js";

export const CLAUDE_ARGS = ["-p", "--output-format", "json", "--no-session-persistence", "--max-turns", "1"] as const;

export interface WorkerResult {
  readonly ok: boolean;
  readonly status: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly summary: string;
  /** How many times the worker was started (1 unless a transient / rate-limit failure was retried). */
  readonly attempts: number;
  readonly lastTransient?: TransientKind;
}

export interface WorkerOptions {
  readonly signal?: AbortSignal;
  /** Total starts allowed for a transient / rate-limit failure. Default 5. */
  readonly maxAttempts?: number;
  readonly backoff?: BackoffOptions;
  readonly log?: (message: string) => void;
}

const subagentRunner = new CommandSubagentRunner({ defaultTimeoutMs: 30 * 60_000, previewChars: 4000 });

/** Locates the `claude` CLI in the standard install locations. */
export function resolveClaudeBinary(exists: (path: string) => boolean = existsSync): string {
  const candidates = [join(homedir(), ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/usr/bin/claude"];
  const found = candidates.find((candidate) => exists(candidate));
  if (found === undefined) throw new Error("claude CLI binary not found in standard install locations");
  return found;
}

/** A local sandbox whose commands start from the minimal allowlisted environment only (no secrets). */
export function createWorkerSandbox(root: string, timeoutMs: number): LocalSandbox {
  return new LocalSandbox({
    mode: "local",
    root,
    env: buildSafeEnv(),
    inheritEnv: false,
    timeoutMs,
    commandAllowlist: ["tirion", "claude"],
  });
}

function toWorkerResult(result: SubagentRunResult, attempts: number): WorkerResult {
  return {
    ok: result.status === "succeeded",
    status: result.status,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    stdout: result.stdout,
    stderr: result.stderr,
    summary: result.summary,
    attempts,
  };
}

function failedResult(message: string, attempts: number): WorkerResult {
  return { ok: false, status: "failed", exitCode: -1, timedOut: false, stdout: "", stderr: message, summary: message, attempts };
}

/** Retries a worker with exponential backoff while its failure looks like a rate limit / transient error. */
async function withBackoff(start: (attempt: number) => Promise<WorkerResult>, options: WorkerOptions): Promise<WorkerResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const log = options.log ?? ((message: string): void => void process.stderr.write(`[shift] ${message}\n`));
  let last = failedResult("worker never started", 0);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    last = await start(attempt);
    if (last.ok || options.signal?.aborted === true || last.timedOut) return last;
    const verdict = detectTransientError(`${last.stderr.slice(-3000)}\n${last.stdout.slice(-3000)}`);
    if (!verdict.transient || verdict.kind === undefined) return last;
    if (attempt === maxAttempts) {
      log(`worker still failing with ${verdict.kind} (${verdict.matched ?? "?"}) after ${attempt} attempts; giving up`);
      return { ...last, lastTransient: verdict.kind };
    }
    const delay = backoffDelayMs(attempt, options.backoff);
    log(`worker hit ${verdict.kind} (${verdict.matched ?? "?"}); retry ${attempt}/${maxAttempts - 1} in ${Math.round(delay / 1000)}s`);
    await sleep(delay, options.signal);
    last = { ...last, lastTransient: verdict.kind };
  }
  return last;
}

/**
 * Runs headless Tirion in build mode inside `repoRoot` through Omega's CommandSubagentRunner.
 * The worker only sees HOME/PATH/TMPDIR/LANG/TERM, so it uses the local logged-in subscription.
 */
export function runTirionBuild(repoRoot: string, prompt: string, timeoutMs: number, options: WorkerOptions = {}): Promise<WorkerResult> {
  const sandbox = createWorkerSandbox(repoRoot, timeoutMs);
  const profile = createShellSubagentProfile({
    id: "shift-tirion-build",
    name: "Tirion build worker",
    runtime: "code-agent",
    command: "tirion",
    args: ["-C", repoRoot, "--mode", "build", "--prompt-permission-mode", "auto-approve-ask", "--format", "text", "--prompt", prompt],
    cwd: ".",
    timeoutMs,
    description: "Headless Tirion build worker for the overnight shift",
  });
  return withBackoff(async (attempt) => {
    try {
      const result = await subagentRunner.run({
        task: "tirion build worker",
        profile,
        sandbox,
        stdin: "",
        timeoutMs,
        traceValueFree: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      return toWorkerResult(result, attempt);
    } catch (error) {
      return failedResult(error instanceof Error ? error.message : String(error), attempt);
    }
  }, options);
}

const envelopeSchema = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
});

/** Extracts the model text from the `claude -p --output-format json` envelope. Throws on an error envelope. */
export function parseClaudeEnvelope(stdout: string): string {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("claude CLI returned non-JSON output");
  }
  const envelope = envelopeSchema.parse(raw);
  if (envelope.is_error === true || envelope.result === undefined) {
    throw new Error(envelope.result ?? `claude CLI reported an error (${envelope.subtype ?? "unknown"})`);
  }
  return envelope.result;
}

export interface ClaudeResult extends WorkerResult {
  /** The model's answer text; empty unless `ok`. */
  readonly text: string;
}

/** Runs `claude -p` once per attempt with the prompt on stdin; transient failures are retried with backoff. */
export async function runClaudePrompt(prompt: string, timeoutMs: number, options: WorkerOptions = {}): Promise<ClaudeResult> {
  let binary: string;
  try {
    binary = resolveClaudeBinary();
  } catch (error) {
    const failure = failedResult(error instanceof Error ? error.message : String(error), 0);
    return { ...failure, text: "" };
  }
  // A neutral scratch directory: claude must not pick up this repo's instructions for stress-test generation.
  const scratch = join(tmpdir(), "smart-zanatomy-shift-scratch");
  mkdirSync(scratch, { recursive: true });
  const sandbox = createWorkerSandbox(scratch, timeoutMs);
  const profile = createShellSubagentProfile({
    id: "shift-claude-prompt",
    name: "Claude prompt worker",
    runtime: "code-agent",
    command: binary,
    args: [...CLAUDE_ARGS],
    cwd: ".",
    timeoutMs,
    description: "Single-turn Claude prompt for the overnight shift",
  });
  let text = "";
  const result = await withBackoff(async (attempt) => {
    try {
      const run = await subagentRunner.run({
        task: "claude prompt",
        profile,
        sandbox,
        stdin: prompt,
        timeoutMs,
        traceValueFree: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      const base = toWorkerResult(run, attempt);
      if (!base.ok && base.stdout.trim() === "") return base;
      try {
        text = parseClaudeEnvelope(base.stdout);
        return { ...base, ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...base, ok: false, stderr: `${base.stderr}\n${message}`.trim() };
      }
    } catch (error) {
      return failedResult(error instanceof Error ? error.message : String(error), attempt);
    }
  }, options);
  return { ...result, text: result.ok ? text : "" };
}
