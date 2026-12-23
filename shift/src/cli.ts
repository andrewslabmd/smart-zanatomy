import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { enrollAccount, ensureActiveAccountEnrolled, listEnrolledAccounts } from "./accountPool.js";
import { runShift, type ShiftConfig } from "./pipeline.js";
import { writeMorningReport } from "./report.js";
import { ShiftStore } from "./store.js";

export const HELP = `Overnight shift runner (Omega + Tirion steps 1-8)

Usage: npm run shift -- [options]

  --run-id <id>                   Run identifier (default: shift-<timestamp>-<rand>; with --resume: the latest run)
  --duration-minutes <n>          Stop starting new rounds after n minutes (default 480)
  --max-rounds <n>                Maximum stress/fix rounds (default 50)
  --min-round-interval-sec <n>    Pause between rounds (default 60)
  --resume                        Continue a stopped or crashed run; completed jobs are never re-run
  --baseline-only                 Only evaluate the Fixed Ruler and tag shift-00-baseline
  --local-only                    No push and no SonarQube Cloud gate
  --report-only                   Regenerate runs/morning-report.{md,html} and exit
  --enroll-account <name>         Sign in another Claude account (claude auth login) and store it as slot <name>
  --list-accounts                 List the enrolled Claude accounts (no secrets) and exit
  --db-path <file>                SQLite state file (default runs/shift-state.sqlite)
  --simulate-crash-after-job <k>  Test hook: SIGKILL this process right after job <k> completes
  --help                          Show this help
`;

export interface CliOptions {
  readonly config: ShiftConfig;
  readonly dbPath: string | undefined;
  readonly reportOnly: boolean;
  readonly help: boolean;
  readonly enrollAccount: string | undefined;
  readonly listAccounts: boolean;
}

function toPositiveInt(raw: string | undefined, fallback: number, flag: string, allowZero = false): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`${flag} must be ${allowZero ? "a non-negative" : "a positive"} integer, got "${raw}"`);
  }
  return value;
}

/** The repository root: shift/src (or shift/dist) -> shift -> repo. */
export function defaultRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function parseCli(argv: readonly string[], repoRoot: string = defaultRepoRoot(), now: Date = new Date()): CliOptions {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      "run-id": { type: "string" },
      "duration-minutes": { type: "string" },
      "max-rounds": { type: "string" },
      "min-round-interval-sec": { type: "string" },
      resume: { type: "boolean" },
      "baseline-only": { type: "boolean" },
      "local-only": { type: "boolean" },
      "report-only": { type: "boolean" },
      "enroll-account": { type: "string" },
      "list-accounts": { type: "boolean" },
      "db-path": { type: "string" },
      "simulate-crash-after-job": { type: "string" },
      help: { type: "boolean" },
    },
  });

  const runsDir = join(repoRoot, "runs");
  const stamp = now.toISOString().replaceAll(/[-:]/g, "").slice(0, 15);
  const runId = values["run-id"] ?? `shift-${stamp}-${randomBytes(2).toString("hex")}`;
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(runId)) throw new Error("--run-id may only contain letters, digits, '.', '_' and '-' (max 80)");

  const crashJob = values["simulate-crash-after-job"];
  const dbPath = values["db-path"] === undefined ? undefined : resolve(values["db-path"]);
  const config: ShiftConfig = {
    runId,
    repoRoot,
    runsDir: dbPath === undefined ? runsDir : dirname(dbPath),
    durationMinutes: toPositiveInt(values["duration-minutes"], 480, "--duration-minutes"),
    maxRounds: toPositiveInt(values["max-rounds"], 50, "--max-rounds"),
    minRoundIntervalSec: toPositiveInt(values["min-round-interval-sec"], 60, "--min-round-interval-sec", true),
    resume: values.resume === true,
    baselineOnly: values["baseline-only"] === true,
    localOnly: values["local-only"] === true,
    simulateCrashAfterJob: crashJob,
  };
  return {
    config,
    dbPath,
    reportOnly: values["report-only"] === true,
    help: values.help === true,
    enrollAccount: values["enroll-account"],
    listAccounts: values["list-accounts"] === true,
  };
}

function formatCooldown(rateLimitedUntil: number, nowMs: number): string {
  return rateLimitedUntil > nowMs ? `rate limited for ${Math.ceil((rateLimitedUntil - nowMs) / 60_000)} more min` : "available";
}

/** Handles the account-pool flags. Returns an exit code, or undefined when no account flag was given. */
async function runAccountCommand(options: CliOptions): Promise<number | undefined> {
  if (options.listAccounts) {
    const accounts = await listEnrolledAccounts();
    if (accounts.length === 0) printLine("no Claude accounts enrolled yet (run: npm run enroll-account <name>)");
    for (const account of accounts) {
      printLine(`${account.active ? "*" : " "} ${account.slot}  ${account.email}  ${formatCooldown(account.rateLimitedUntil, Date.now())}`);
    }
    return 0;
  }
  if (options.enrollAccount !== undefined) {
    const enrolled = await enrollAccount(options.enrollAccount);
    printLine(`enrolled Claude account ${enrolled.slot} (${enrolled.email})`);
    return 0;
  }
  return undefined;
}

/** Saves the signed-in Claude account into the rotation pool; a failure is only a warning. */
async function enrollActiveAccount(): Promise<void> {
  try {
    const active = await ensureActiveAccountEnrolled();
    printLine(active === null ? "warning: no signed-in Claude account found; account rotation is unavailable" : `Claude account pool: active account ${active.slot}`);
  } catch (error) {
    printLine(`warning: could not enrol the active Claude account: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function printLine(message: string): void {
  process.stdout.write(`${message}\n`);
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCli(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }
  if (options.help) {
    printLine(HELP);
    return 0;
  }

  try {
    const accountExit = await runAccountCommand(options);
    if (accountExit !== undefined) return accountExit;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const store = new ShiftStore({ runsDir: options.config.runsDir, ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}) });
  try {
    // With --resume / --report-only and no explicit --run-id, act on the latest run.
    const explicit = argv.some((arg) => arg === "--run-id" || arg.startsWith("--run-id="));
    const latest = store.latestRunId();
    const runId = !explicit && (options.config.resume || options.reportOnly) && latest !== undefined ? latest : options.config.runId;
    const config: ShiftConfig = { ...options.config, runId };

    if (options.reportOnly) {
      const written = writeMorningReport(store, runId, config.runsDir);
      if (written === undefined) {
        process.stderr.write(`No run "${runId}" found in ${store.dbPath}\n`);
        return 1;
      }
      printLine(`wrote ${written.markdown}\nwrote ${written.html}`);
      return 0;
    }

    await enrollActiveAccount();

    const abort = new AbortController();
    const onSignal = (name: string): void => {
      printLine(`\nreceived ${name}; stopping cleanly (resume with --resume)`);
      abort.abort();
    };
    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));

    printLine(`shift run ${runId} (${config.localOnly ? "local-only" : "push + SonarQube Cloud"}${config.resume ? ", resume" : ""})`);
    const outcome = await runShift(config, store, abort.signal, printLine);
    printLine(`shift ${outcome}; report: ${join(config.runsDir, "morning-report.html")}`);
    return outcome === "completed" ? 0 : 130;
  } catch (error) {
    process.stderr.write(`shift failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    store.close();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
