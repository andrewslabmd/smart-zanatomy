import { spawn } from "node:child_process";

export interface ProcessOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly stdin?: string;
  /** Each stream keeps at most this many trailing characters. Default 8 MiB. */
  readonly maxOutputChars?: number;
  readonly signal?: AbortSignal;
}

export interface ProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

const DEFAULT_MAX_OUTPUT_CHARS = 8 * 1024 * 1024;

/**
 * Runs a program directly (never through a shell) with an args array.
 * Resolves for every outcome; spawn failures resolve with code -1 and the message in `stderr`.
 */
export function runProcess(command: string, args: readonly string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve) => {
    const maxChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env === undefined ? process.env : { ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    };

    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGTERM");
    };

    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill("SIGKILL");
      },
      options.timeoutMs ?? 10 * 60_000,
    );
    timer.unref();

    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > maxChars) stdout = stdout.slice(-maxChars);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > maxChars) stderr = stderr.slice(-maxChars);
    });
    child.on("error", (error) => {
      stderr += `spawn failed: ${error.message}`;
      finish(-1);
    });
    child.on("close", (code, signal) => {
      finish(code ?? (signal === null ? -1 : 128));
    });
    child.stdin.on("error", () => {
      // The close/error handlers report the failure; a closed stdin is not itself fatal.
    });
    child.stdin.end(options.stdin ?? "");
  });
}

/** Keeps the last `maxChars` of a text, with a marker when something was dropped. */
export function tail(textValue: string, maxChars: number): string {
  return textValue.length <= maxChars ? textValue : `…[truncated]\n${textValue.slice(-maxChars)}`;
}
