import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { resolveClaudeBinary } from "./claudeBinary.js";
import { runProcess } from "./exec.js";
import { buildSafeEnv, sleep } from "./safety.js";

/**
 * A small pool of Claude subscription accounts. Credentials live ONLY in the macOS Keychain; the JSON files
 * on disk hold the non-secret account metadata (email, oauthAccount, cool-down) and never any token.
 */

const ACTIVE_SERVICE = "Claude Code-credentials";
const SLOT_SERVICE_PREFIX = "smart-zanatomy-claude-slot-";
const SLOT_NAME_PATTERN = /^[a-z0-9_-]{1,32}$/;
const DEFAULT_COOLDOWN_MS = 30 * 60_000;
const STALE_LOCK_MS = 60_000;
const LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 250;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const SECURITY_TIMEOUT_MS = 15_000;

export interface SlotSummary {
  readonly slot: string;
  readonly email: string;
  readonly rateLimitedUntil: number;
}

export interface AccountSummary extends SlotSummary {
  readonly active: boolean;
}

export interface EnrolledAccount {
  readonly slot: string;
  readonly email: string;
}

export interface RotationResult {
  readonly rotated: boolean;
  readonly from: string;
  readonly to: string;
  /** Other enrolled slots that were off cool-down when the rotation was evaluated. */
  readonly availableSlots: readonly string[];
}

export interface AuthStatus {
  readonly email: string;
}

/** Keychain access for the active Claude credential and the per-slot copies. Values are never logged. */
export interface Keychain {
  readActive(): Promise<string | null>;
  writeActive(value: string): Promise<boolean>;
  readSlot(slot: string): Promise<string | null>;
  writeSlot(slot: string, value: string): Promise<boolean>;
}

export interface PoolDeps {
  readonly poolDir: string;
  readonly claudeJsonPath: string;
  readonly keychain: Keychain;
  readonly authStatus: () => Promise<AuthStatus | null>;
  readonly login: () => Promise<boolean>;
  readonly now: () => number;
  readonly lockWaitMs: number;
}

// ---- pure helpers ---------------------------------------------------------------------------------------

/** `andrew@openhumanatlas.com` -> `andrew`: the lower-cased local part restricted to `[a-z0-9_-]`. */
export function slotNameFromEmail(email: string): string {
  const local = email.split("@", 1)[0] ?? "";
  return local.toLowerCase().replaceAll(/[^a-z0-9_-]/g, "").slice(0, 32);
}

export function isValidSlotName(name: string): boolean {
  return SLOT_NAME_PATTERN.test(name);
}

/** The next slot other than `activeSlot` that is off cool-down; the one that was limited longest ago wins. */
export function selectNextSlot(slots: readonly SlotSummary[], activeSlot: string, nowMs: number): SlotSummary | null {
  const candidates = slots.filter((slot) => slot.slot !== activeSlot && slot.rateLimitedUntil <= nowMs);
  const sorted = [...candidates].sort((a, b) => a.rateLimitedUntil - b.rateLimitedUntil || a.slot.localeCompare(b.slot));
  return sorted[0] ?? null;
}

const authStatusSchema = z.object({ email: z.string().optional(), loggedIn: z.boolean().optional() }).passthrough();

/** Reads the signed-in email from `claude auth status` output (JSON, or any text containing an address). */
export function parseAuthStatus(stdout: string): AuthStatus | null {
  try {
    const parsed = authStatusSchema.safeParse(JSON.parse(stdout));
    if (parsed.success) {
      return parsed.data.loggedIn === false || parsed.data.email === undefined || parsed.data.email === "" ? null : { email: parsed.data.email };
    }
  } catch {
    // Not JSON: fall through to the plain-text reading.
  }
  const token = stdout.split(/\s+/).find((word) => word.includes("@") && word.includes("."));
  return token === undefined ? null : { email: trimPunctuation(token) };
}

function isAlphanumeric(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9]/.test(char);
}

/** Strips leading / trailing punctuation such as quotes, commas or parentheses around an address. */
function trimPunctuation(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && !isAlphanumeric(word[start])) start += 1;
  while (end > start && !isAlphanumeric(word[end - 1])) end -= 1;
  return word.slice(start, end);
}

// ---- filesystem -----------------------------------------------------------------------------------------

const slotMetaSchema = z.object({
  slot: z.string(),
  email: z.string(),
  oauthAccount: z.unknown().optional(),
  rateLimitedUntil: z.number().default(0),
});

interface SlotMeta {
  readonly slot: string;
  readonly email: string;
  readonly oauthAccount: unknown;
  readonly rateLimitedUntil: number;
}

function slotsDir(deps: PoolDeps): string {
  return join(deps.poolDir, "slots");
}

function slotPath(deps: PoolDeps, slot: string): string {
  return join(slotsDir(deps), `${slot}.json`);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodSync(path, PRIVATE_DIR_MODE);
}

function ensurePool(deps: PoolDeps): void {
  ensurePrivateDir(deps.poolDir);
  ensurePrivateDir(slotsDir(deps));
}

function readSlotMeta(deps: PoolDeps, slot: string): SlotMeta | null {
  try {
    const parsed = slotMetaSchema.parse(JSON.parse(readFileSync(slotPath(deps, slot), "utf8")));
    return { slot: parsed.slot, email: parsed.email, oauthAccount: parsed.oauthAccount ?? null, rateLimitedUntil: parsed.rateLimitedUntil };
  } catch {
    // Missing or corrupt metadata means the slot is not enrolled.
    return null;
  }
}

function writeSlotMeta(deps: PoolDeps, meta: SlotMeta): void {
  ensurePool(deps);
  const path = slotPath(deps, meta.slot);
  writeFileSync(path, `${JSON.stringify(meta, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
  chmodSync(path, PRIVATE_FILE_MODE);
}

function readAllSlotMetas(deps: PoolDeps): SlotMeta[] {
  if (!existsSync(slotsDir(deps))) return [];
  const metas: SlotMeta[] = [];
  for (const file of readdirSync(slotsDir(deps)).filter((name) => name.endsWith(".json")).sort()) {
    const meta = readSlotMeta(deps, file.slice(0, -".json".length));
    if (meta !== null) metas.push(meta);
  }
  return metas;
}

function readClaudeJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readOauthAccount(path: string): unknown {
  return readClaudeJson(path).oauthAccount ?? null;
}

/** Replaces only `oauthAccount` in `~/.claude.json`: temp file + rename, keeping the file's mode (default 0600). */
function writeOauthAccount(path: string, oauthAccount: unknown): void {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : PRIVATE_FILE_MODE;
  const next = { ...readClaudeJson(path), oauthAccount };
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode });
  chmodSync(temp, mode);
  renameSync(temp, path);
}

// ---- lock -------------------------------------------------------------------------------------------------

function tryCreateLock(path: string): boolean {
  try {
    const descriptor = openSync(path, "wx", PRIVATE_FILE_MODE);
    writeFileSync(descriptor, String(process.pid));
    closeSync(descriptor);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function removeStaleLock(path: string, nowMs: number): void {
  try {
    if (nowMs - statSync(path).mtimeMs > STALE_LOCK_MS) unlinkSync(path);
  } catch {
    // The holder released it in the meantime.
  }
}

async function withRotationLock<T>(deps: PoolDeps, work: () => Promise<T>): Promise<T | null> {
  ensurePool(deps);
  const path = join(deps.poolDir, "rotate.lock");
  const giveUpAt = deps.now() + deps.lockWaitMs;
  while (!tryCreateLock(path)) {
    removeStaleLock(path, deps.now());
    if (deps.now() >= giveUpAt) return null;
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await work();
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // Already removed as stale by another process.
    }
  }
}

// ---- real dependencies ------------------------------------------------------------------------------------

function createKeychain(user: string): Keychain {
  const run = (args: readonly string[]) => runProcess("security", args, { env: buildSafeEnv(), timeoutMs: SECURITY_TIMEOUT_MS, maxOutputChars: 1_000_000 });
  const read = async (args: readonly string[]): Promise<string | null> => {
    const result = await run(args);
    const value = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return result.code === 0 && value !== "" ? value : null;
  };
  const write = async (service: string, value: string): Promise<boolean> => (await run(["add-generic-password", "-U", "-a", user, "-s", service, "-w", value])).code === 0;
  return {
    readActive: () => read(["find-generic-password", "-s", ACTIVE_SERVICE, "-w"]),
    writeActive: (value) => write(ACTIVE_SERVICE, value),
    readSlot: (slot) => read(["find-generic-password", "-a", user, "-s", `${SLOT_SERVICE_PREFIX}${slot}`, "-w"]),
    writeSlot: (slot, value) => write(`${SLOT_SERVICE_PREFIX}${slot}`, value),
  };
}

async function readAuthStatus(): Promise<AuthStatus | null> {
  try {
    const result = await runProcess(resolveClaudeBinary(), ["auth", "status"], { env: buildSafeEnv(), timeoutMs: 30_000, maxOutputChars: 20_000 });
    return result.code === 0 ? parseAuthStatus(result.stdout) : null;
  } catch {
    return null;
  }
}

function runInteractiveLogin(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let binary: string;
    try {
      binary = resolveClaudeBinary();
    } catch {
      resolve(false);
      return;
    }
    const child = spawn(binary, ["auth", "login"], { stdio: "inherit", env: buildSafeEnv() });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

export function defaultPoolDeps(): PoolDeps {
  const home = homedir();
  return {
    poolDir: join(home, ".claude", "shift-account-pool"),
    claudeJsonPath: join(home, ".claude.json"),
    keychain: createKeychain(userInfo().username),
    authStatus: readAuthStatus,
    login: runInteractiveLogin,
    now: () => Date.now(),
    lockWaitMs: LOCK_WAIT_MS,
  };
}

// ---- public API -------------------------------------------------------------------------------------------

async function saveActiveAs(deps: PoolDeps, slot: string, email: string): Promise<EnrolledAccount | null> {
  const blob = await deps.keychain.readActive();
  if (blob === null || !(await deps.keychain.writeSlot(slot, blob))) return null;
  const existing = readSlotMeta(deps, slot);
  writeSlotMeta(deps, {
    slot,
    email,
    oauthAccount: readOauthAccount(deps.claudeJsonPath),
    rateLimitedUntil: existing?.rateLimitedUntil ?? 0,
  });
  return { slot, email };
}

/** Saves the currently signed-in account into its slot (keeping any cool-down). Null when nobody is signed in. */
export async function ensureActiveAccountEnrolled(deps: PoolDeps = defaultPoolDeps()): Promise<EnrolledAccount | null> {
  const status = await deps.authStatus();
  if (status === null) return null;
  const slot = slotNameFromEmail(status.email);
  if (!isValidSlotName(slot)) return null;
  return saveActiveAs(deps, slot, status.email);
}

/** Non-secret summaries of every enrolled slot. */
export async function listEnrolledAccounts(deps: PoolDeps = defaultPoolDeps()): Promise<AccountSummary[]> {
  const status = await deps.authStatus();
  const activeSlot = status === null ? "" : slotNameFromEmail(status.email);
  return readAllSlotMetas(deps).map((meta) => ({
    slot: meta.slot,
    email: meta.email,
    active: meta.slot === activeSlot,
    rateLimitedUntil: meta.rateLimitedUntil,
  }));
}

/** Signs in a further account with `claude auth login` and stores it as `slotName`; the current account is saved first. */
export async function enrollAccount(slotName: string, deps: PoolDeps = defaultPoolDeps()): Promise<EnrolledAccount> {
  if (!isValidSlotName(slotName)) throw new Error("slot name must match ^[a-z0-9_-]{1,32}$");
  await ensureActiveAccountEnrolled(deps);
  if (!(await deps.login())) throw new Error("claude auth login did not complete");
  const status = await deps.authStatus();
  if (status === null) throw new Error("no signed-in Claude account after login");
  const saved = await saveActiveAs(deps, slotName, status.email);
  if (saved === null) throw new Error("could not save the signed-in account to the macOS Keychain");
  return saved;
}

function unrotated(from: string, available: readonly string[]): RotationResult {
  return { rotated: false, from, to: from, availableSlots: available };
}

async function rotateLocked(deps: PoolDeps, cooldownMs: number): Promise<RotationResult> {
  const active = await ensureActiveAccountEnrolled(deps);
  if (active === null) return unrotated("unknown", []);
  const now = deps.now();
  // Reload from disk: a slot enrolled while the shift runs is picked up here.
  const current = readSlotMeta(deps, active.slot);
  writeSlotMeta(deps, {
    slot: active.slot,
    email: active.email,
    oauthAccount: current?.oauthAccount ?? null,
    rateLimitedUntil: now + cooldownMs,
  });
  const slots = readAllSlotMetas(deps);
  const available = slots.filter((meta) => meta.slot !== active.slot && meta.rateLimitedUntil <= now).map((meta) => meta.slot);
  const next = selectNextSlot(slots, active.slot, now);
  if (next === null) return unrotated(active.slot, available);
  const blob = await deps.keychain.readSlot(next.slot);
  if (blob === null || !(await deps.keychain.writeActive(blob))) return unrotated(active.slot, available);
  const meta = slots.find((item) => item.slot === next.slot);
  if (meta?.oauthAccount !== undefined && meta.oauthAccount !== null) writeOauthAccount(deps.claudeJsonPath, meta.oauthAccount);
  return { rotated: true, from: active.slot, to: next.slot, availableSlots: available };
}

/**
 * Marks the active account rate limited and switches the Keychain to the next account that is off cool-down.
 * Never throws: any failure is reported as "not rotated" so the caller falls back to plain backoff.
 */
export async function rotateOnRateLimit(cooldownMs: number = DEFAULT_COOLDOWN_MS, deps: PoolDeps = defaultPoolDeps()): Promise<RotationResult> {
  try {
    const result = await withRotationLock(deps, () => rotateLocked(deps, cooldownMs));
    return result ?? unrotated("unknown", []);
  } catch {
    return unrotated("unknown", []);
  }
}
