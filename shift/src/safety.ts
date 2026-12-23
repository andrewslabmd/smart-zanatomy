/**
 * Safety helpers shared by the worker runner and the QA gates:
 * - a strict environment allowlist so no secret ever reaches a child worker;
 * - a transient / rate-limit error detector with exponential backoff.
 */

/** The only host variables a child worker may inherit (USER/LOGNAME are required for macOS Keychain lookup by claude/tirion). */
export const ENV_ALLOWLIST = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "TERM"] as const;

const SECRET_SUFFIXES = ["_API_KEY", "_APIKEY", "_TOKEN", "_SECRET", "_PASSWORD", "_PASSWD", "_CREDENTIALS"];
const SECRET_PREFIXES = ["SONAR", "OPENAI", "ANTHROPIC", "GITHUB_", "GH_", "AWS_", "GOOGLE_", "AZURE_", "NPM_"];

/** True for any variable name that looks like it carries a credential. */
export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return SECRET_SUFFIXES.some((suffix) => upper.endsWith(suffix)) || SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Builds the minimal child environment: only allowlisted host variables, plus explicit non-secret extras.
 * Secret-looking names are dropped even when passed as extras.
 */
export function buildSafeEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (!isSecretEnvName(name)) env[name] = value;
  }
  return env;
}

export type TransientKind = "rate_limit" | "transient";

export interface TransientVerdict {
  readonly transient: boolean;
  readonly kind?: TransientKind;
  readonly matched?: string;
}

const RATE_LIMIT_MARKERS = [
  "rate limit",
  "rate_limit",
  "ratelimit",
  "too many requests",
  "429",
  "quota",
  "usage limit",
  "limit reached",
  "overloaded",
  "529",
  "credit balance",
  "resource_exhausted",
];

const TRANSIENT_MARKERS = [
  "econnreset",
  "etimedout",
  "econnrefused",
  "enotfound",
  "eai_again",
  "socket hang up",
  "temporarily unavailable",
  "service unavailable",
  "502 bad gateway",
  "503",
  "504",
  "try again",
  "network error",
  "fetch failed",
];

/** Classifies worker output / error text as a rate limit, another transient failure, or neither. */
export function detectTransientError(text: string): TransientVerdict {
  const lower = text.toLowerCase();
  for (const marker of RATE_LIMIT_MARKERS) {
    if (lower.includes(marker)) return { transient: true, kind: "rate_limit", matched: marker };
  }
  for (const marker of TRANSIENT_MARKERS) {
    if (lower.includes(marker)) return { transient: true, kind: "transient", matched: marker };
  }
  return { transient: false };
}

export interface BackoffOptions {
  readonly baseMs?: number;
  readonly maxMs?: number;
}

/** Exponential backoff: base * 2^(attempt-1), capped. `attempt` starts at 1. Deterministic (no jitter). */
export function backoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? 30_000;
  const max = options.maxMs ?? 15 * 60_000;
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  return Math.min(max, base * 2 ** exponent);
}

/** Sleeps for `ms`, resolving early (never rejecting) when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
