import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  enrollAccount,
  ensureActiveAccountEnrolled,
  listEnrolledAccounts,
  parseAuthStatus,
  rotateOnRateLimit,
  selectNextSlot,
  slotNameFromEmail,
  type Keychain,
  type PoolDeps,
  type SlotSummary,
} from "./accountPool.js";

const SECRET_PREFIX = "secret-credential-blob-";

describe("slotNameFromEmail", () => {
  it("keeps the lower-cased local part restricted to [a-z0-9_-]", () => {
    expect(slotNameFromEmail("andrew@openhumanatlas.com")).toBe("andrew");
    expect(slotNameFromEmail("Mario.Flores+shift@example.com")).toBe("mariofloresshift");
    expect(slotNameFromEmail("a_b-c9@x.io")).toBe("a_b-c9");
    expect(slotNameFromEmail("@nothing.com")).toBe("");
  });
});

describe("selectNextSlot", () => {
  const slots: SlotSummary[] = [
    { slot: "andrew", email: "a@x.io", rateLimitedUntil: 0 },
    { slot: "mario", email: "m@x.io", rateLimitedUntil: 500 },
    { slot: "zed", email: "z@x.io", rateLimitedUntil: 100 },
  ];

  it("never picks the active slot and prefers the slot limited longest ago", () => {
    expect(selectNextSlot(slots, "andrew", 1000)?.slot).toBe("zed");
    expect(selectNextSlot(slots, "zed", 1000)?.slot).toBe("andrew");
  });

  it("skips slots still cooling down and returns null when none is available", () => {
    expect(selectNextSlot(slots, "andrew", 300)?.slot).toBe("zed");
    expect(selectNextSlot(slots, "andrew", 50)).toBeNull();
    expect(selectNextSlot([slots[0] as SlotSummary], "andrew", 1000)).toBeNull();
    expect(selectNextSlot([], "andrew", 1000)).toBeNull();
  });
});

describe("parseAuthStatus", () => {
  it("reads JSON and plain text, and treats a logged-out status as no account", () => {
    expect(parseAuthStatus(JSON.stringify({ loggedIn: true, email: "andrew@openhumanatlas.com" }))).toEqual({ email: "andrew@openhumanatlas.com" });
    expect(parseAuthStatus(JSON.stringify({ loggedIn: false }))).toBeNull();
    expect(parseAuthStatus(JSON.stringify({ loggedIn: true }))).toBeNull();
    expect(parseAuthStatus("Logged in as (mario@example.com).")).toEqual({ email: "mario@example.com" });
    expect(parseAuthStatus("Not logged in")).toBeNull();
  });
});

describe("account pool on disk", () => {
  let dir: string;
  let activeBlob: string;
  let clock: number;
  let keychainSlots: Map<string, string>;
  let loginAs: string;

  const emailOf = (blob: string): string => `${blob.slice(SECRET_PREFIX.length)}@example.com`;

  function makeDeps(): PoolDeps {
    const keychain: Keychain = {
      readActive: async () => activeBlob,
      writeActive: async (value) => {
        activeBlob = value;
        return true;
      },
      readSlot: async (slot) => keychainSlots.get(slot) ?? null,
      writeSlot: async (slot, value) => {
        keychainSlots.set(slot, value);
        return true;
      },
    };
    return {
      poolDir: join(dir, "pool"),
      claudeJsonPath: join(dir, "claude.json"),
      keychain,
      authStatus: async () => ({ email: emailOf(activeBlob) }),
      login: async () => {
        activeBlob = `${SECRET_PREFIX}${loginAs}`;
        return true;
      },
      now: () => clock,
      lockWaitMs: 200,
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "shift-pool-"));
    activeBlob = `${SECRET_PREFIX}andrew`;
    keychainSlots = new Map();
    clock = 1_000_000;
    loginAs = "mario";
    writeFileSync(join(dir, "claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "andrew@example.com" }, theme: "dark" }), { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("enrols the active account with private permissions and no secret on disk", async () => {
    const deps = makeDeps();
    expect(await ensureActiveAccountEnrolled(deps)).toEqual({ slot: "andrew", email: "andrew@example.com" });
    const file = join(dir, "pool", "slots", "andrew.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "pool")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "pool", "slots")).mode & 0o777).toBe(0o700);
    const content = readFileSync(file, "utf8");
    expect(content).not.toContain(SECRET_PREFIX);
    expect(JSON.parse(content)).toMatchObject({ slot: "andrew", email: "andrew@example.com", oauthAccount: { emailAddress: "andrew@example.com" }, rateLimitedUntil: 0 });
    expect(keychainSlots.get("andrew")).toBe(`${SECRET_PREFIX}andrew`);
  });

  it("enrols nothing when nobody is signed in", async () => {
    const deps: PoolDeps = { ...makeDeps(), authStatus: async () => null };
    expect(await ensureActiveAccountEnrolled(deps)).toBeNull();
  });

  it("enrols a second account, saving the current one first, and lists both without secrets", async () => {
    const deps = makeDeps();
    await expect(enrollAccount("Bad Name", deps)).rejects.toThrow("slot name");
    expect(await enrollAccount("mario", deps)).toEqual({ slot: "mario", email: "mario@example.com" });
    expect(keychainSlots.get("andrew")).toBe(`${SECRET_PREFIX}andrew`);
    expect(keychainSlots.get("mario")).toBe(`${SECRET_PREFIX}mario`);
    const accounts = await listEnrolledAccounts(deps);
    expect(accounts).toEqual([
      { slot: "andrew", email: "andrew@example.com", active: false, rateLimitedUntil: 0 },
      { slot: "mario", email: "mario@example.com", active: true, rateLimitedUntil: 0 },
    ]);
    expect(JSON.stringify(accounts)).not.toContain(SECRET_PREFIX);
  });

  it("fails enrolment when the login does not complete", async () => {
    const deps: PoolDeps = { ...makeDeps(), login: async () => false };
    await expect(enrollAccount("mario", deps)).rejects.toThrow("did not complete");
  });

  it("rotates to a slot enrolled mid-shift, cools the old one down and updates oauthAccount", async () => {
    const deps = makeDeps();
    await ensureActiveAccountEnrolled(deps);
    // Not rotated yet: only one account exists.
    expect(await rotateOnRateLimit(30 * 60_000, deps)).toEqual({ rotated: false, from: "andrew", to: "andrew", availableSlots: [] });

    clock += 31 * 60_000;
    keychainSlots.set("mario", `${SECRET_PREFIX}mario`);
    writeFileSync(
      join(dir, "pool", "slots", "mario.json"),
      JSON.stringify({ slot: "mario", email: "mario@example.com", oauthAccount: { emailAddress: "mario@example.com" }, rateLimitedUntil: 0 }),
      { mode: 0o600 },
    );
    const result = await rotateOnRateLimit(30 * 60_000, deps);
    expect(result).toEqual({ rotated: true, from: "andrew", to: "mario", availableSlots: ["mario"] });
    expect(activeBlob).toBe(`${SECRET_PREFIX}mario`);
    const claudeJson = JSON.parse(readFileSync(join(dir, "claude.json"), "utf8")) as Record<string, unknown>;
    expect(claudeJson).toEqual({ oauthAccount: { emailAddress: "mario@example.com" }, theme: "dark" });
    expect(statSync(join(dir, "claude.json")).mode & 0o777).toBe(0o600);
    const andrew = JSON.parse(readFileSync(join(dir, "pool", "slots", "andrew.json"), "utf8")) as { rateLimitedUntil: number };
    expect(andrew.rateLimitedUntil).toBe(clock + 30 * 60_000);
  });

  it("does not rotate when every other account is cooling down", async () => {
    const deps = makeDeps();
    await ensureActiveAccountEnrolled(deps);
    keychainSlots.set("mario", `${SECRET_PREFIX}mario`);
    writeFileSync(
      join(dir, "pool", "slots", "mario.json"),
      JSON.stringify({ slot: "mario", email: "mario@example.com", oauthAccount: null, rateLimitedUntil: clock + 60_000 }),
      { mode: 0o600 },
    );
    const result = await rotateOnRateLimit(30 * 60_000, deps);
    expect(result).toEqual({ rotated: false, from: "andrew", to: "andrew", availableSlots: [] });
    expect(activeBlob).toBe(`${SECRET_PREFIX}andrew`);
  });

  it("reports not rotated (never throws) when no account is signed in", async () => {
    const deps: PoolDeps = { ...makeDeps(), authStatus: async () => null };
    expect(await rotateOnRateLimit(1000, deps)).toMatchObject({ rotated: false });
  });

  it("recovers a stale lock file and gives up on a fresh one", async () => {
    const deps = makeDeps();
    await ensureActiveAccountEnrolled(deps);
    const lock = join(dir, "pool", "rotate.lock");
    writeFileSync(lock, "999999", { mode: 0o600 });
    // Fresh lock held by someone else: the rotation reports "not rotated" after the short wait.
    let ticking = Date.now();
    const waiting: PoolDeps = { ...deps, now: () => (ticking += 100) };
    expect(await rotateOnRateLimit(1000, waiting)).toMatchObject({ rotated: false, from: "unknown" });
    // The same lock is now considered stale (the injected clock moved past 60s).
    const later: PoolDeps = { ...deps, now: () => Date.now() + 120_000 };
    expect(await rotateOnRateLimit(1000, later)).toMatchObject({ from: "andrew" });
  });
});
