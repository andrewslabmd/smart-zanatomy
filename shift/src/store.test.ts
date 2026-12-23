import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ShiftStore, type CheckpointInput } from "./store.js";

let dir: string;
let store: ShiftStore;
const RUN = "run-1";

function checkpoint(overrides: Partial<CheckpointInput> = {}): CheckpointInput {
  return {
    runId: RUN,
    stepName: "shift-00-baseline",
    gitSha: "abc123",
    gitTag: "shift-00-baseline",
    rulerPassRate: 0.4,
    rulerPassed: 10,
    rulerTotal: 25,
    rulerAvgF1: 0.5,
    unmatchedCount: 3,
    edgeCasesPassed: 0,
    edgeCasesTotal: 0,
    sonarStatus: "",
    sonarIssues: 0,
    secretsCount: 0,
    promoted: true,
    summary: "baseline",
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shift-store-"));
  store = new ShiftStore({ dbPath: join(dir, "state.sqlite") });
  store.getOrCreateRun(RUN, { durationMinutes: 1 });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("runs", () => {
  it("returns the existing run instead of creating a second one", () => {
    const first = store.getOrCreateRun(RUN, { changed: true });
    expect(first.configJson).toBe(JSON.stringify({ durationMinutes: 1 }));
    expect(store.latestRunId()).toBe(RUN);
  });
});

describe("job idempotency", () => {
  it("never reports an unknown job as completed and skips completed ones", () => {
    expect(store.isJobCompleted(RUN, "step-1")).toBe(false);
    store.startJob(RUN, "step-1", "layer1");
    expect(store.isJobCompleted(RUN, "step-1")).toBe(false);
    store.completeJob(RUN, "step-1", { ok: true });
    expect(store.isJobCompleted(RUN, "step-1")).toBe(true);
    expect(store.getJob(RUN, "step-1")?.resultJson).toBe('{"ok":true}');
  });

  it("increments the attempt counter on every start and keeps a completed job untouched", () => {
    expect(store.startJob(RUN, "step-2", "layer2").attempt).toBe(1);
    store.failJob(RUN, "step-2", "boom");
    expect(store.getJob(RUN, "step-2")?.status).toBe("failed");
    expect(store.startJob(RUN, "step-2", "layer2").attempt).toBe(2);
    store.completeJob(RUN, "step-2", 1);
    const again = store.startJob(RUN, "step-2", "layer2");
    expect(again.status).toBe("completed");
    expect(again.attempt).toBe(2);
    store.failJob(RUN, "step-2", "late failure");
    expect(store.isJobCompleted(RUN, "step-2")).toBe(true);
  });

  it("markInterruptedRunningJobs recovers running rows and preserves completed ones", () => {
    store.startJob(RUN, "done", "a");
    store.completeJob(RUN, "done", { ok: 1 });
    store.startJob(RUN, "crashed-1", "b");
    store.startJob(RUN, "crashed-2", "c");
    store.startJob(RUN, "failed", "d");
    store.failJob(RUN, "failed", "x");

    const interrupted = store.markInterruptedRunningJobs(RUN);
    expect(interrupted.sort()).toEqual(["crashed-1", "crashed-2"]);
    expect(store.getJob(RUN, "crashed-1")?.status).toBe("interrupted");
    expect(store.getJob(RUN, "done")?.status).toBe("completed");
    expect(store.getJob(RUN, "failed")?.status).toBe("failed");
    expect(store.markInterruptedRunningJobs(RUN)).toEqual([]);

    expect(store.startJob(RUN, "crashed-1", "b").status).toBe("running");
    expect(store.isJobCompleted(RUN, "done")).toBe(true);
  });

  it("scopes jobs to their run", () => {
    store.getOrCreateRun("run-2", {});
    store.startJob(RUN, "k", "s");
    store.completeJob(RUN, "k", null);
    expect(store.isJobCompleted("run-2", "k")).toBe(false);
  });
});

describe("checkpoints", () => {
  it("round-trips a checkpoint and lists in insertion order", () => {
    store.recordCheckpoint(checkpoint());
    store.recordCheckpoint(checkpoint({ stepName: "round-1", gitTag: "shift-04-round-1", rulerPassed: 14, rulerAvgF1: 0.7, promoted: true }));
    const list = store.listCheckpoints(RUN);
    expect(list.map((item) => item.stepName)).toEqual(["shift-00-baseline", "round-1"]);
    expect(list[1]).toMatchObject({ rulerPassed: 14, rulerAvgF1: 0.7, promoted: true, gitTag: "shift-04-round-1" });
  });

  it("replaces a retried step's checkpoint and finds the best promoted one", () => {
    store.recordCheckpoint(checkpoint({ stepName: "round-1", rulerPassed: 12, promoted: true }));
    store.recordCheckpoint(checkpoint({ stepName: "round-2", rulerPassed: 20, promoted: false }));
    store.recordCheckpoint(checkpoint({ stepName: "round-1", rulerPassed: 15, promoted: true }));
    expect(store.listCheckpoints(RUN)).toHaveLength(2);
    expect(store.bestPromotedCheckpoint(RUN)?.rulerPassed).toBe(15);
  });
});

describe("bugs", () => {
  it("records, lists and updates bugs", () => {
    const id = store.recordBug({
      runId: RUN,
      roundNum: 1,
      category: "typos_and_phonetic",
      queryText: "show the femor",
      failureReason: "0 matches",
      unmatched: ["Femor"],
      returnedNames: [],
    });
    const [bug] = store.listBugs(RUN);
    expect(bug).toMatchObject({ id, status: "open", unmatched: ["Femor"], fixCommit: null });
    store.updateBugStatus(id, "fixed", "deadbeef");
    expect(store.listBugs(RUN)[0]).toMatchObject({ status: "fixed", fixCommit: "deadbeef" });
    store.updateBugStatus(id, "rolled_back");
    expect(store.listBugs(RUN)[0]).toMatchObject({ status: "rolled_back", fixCommit: "deadbeef" });
  });

  it("deletes a round's bugs so a retry does not duplicate them", () => {
    const base = { runId: RUN, category: "c", queryText: "q", failureReason: "r", unmatched: [], returnedNames: [] };
    store.recordBug({ ...base, roundNum: 1 });
    store.recordBug({ ...base, roundNum: 2 });
    store.deleteBugsForRound(RUN, 1);
    expect(store.listBugs(RUN).map((bug) => bug.roundNum)).toEqual([2]);
  });
});

describe("visual checks and events", () => {
  const visual = {
    runId: RUN,
    stepName: "shift-00-baseline",
    queryId: "heart-en",
    queryText: "show the heart",
    phase: "before" as const,
    screenshotPath: "/tmp/heart.png",
    pillText: "Heart.t +3",
    commandsSummary: "Fade others · Heart.t ; Focus · Heart.t",
    verdict: "FAIL" as const,
    targetVisible: false,
    occluded: true,
    anatomyCorrect: true,
    reason: "chest muscles block the heart",
  };

  it("round-trips a visual check with its booleans and verdict", () => {
    store.recordVisualCheck(visual);
    store.recordVisualCheck({ ...visual, phase: "after", verdict: "PASS", targetVisible: true, occluded: false, reason: "clear" });
    const [first, second] = store.listVisualChecks(RUN);
    expect(first).toMatchObject({ ...visual, id: expect.any(Number), createdAt: expect.any(String) });
    expect(second).toMatchObject({ phase: "after", verdict: "PASS", targetVisible: true, occluded: false, anatomyCorrect: true });
    expect(store.listVisualChecks("other-run")).toEqual([]);
  });

  it("counts events per run and kind", () => {
    store.recordEvent(RUN, "account_rotation", "andrew -> mario");
    store.recordEvent(RUN, "account_rotation", "mario -> andrew");
    store.recordEvent(RUN, "resume", "x");
    expect(store.countEvents(RUN, "account_rotation")).toBe(2);
    expect(store.countEvents(RUN, "resume")).toBe(1);
    expect(store.countEvents("other-run", "resume")).toBe(0);
  });
});

describe("omega mirrors", () => {
  it("never throws, even when the memory file location is unusable", async () => {
    const broken = new ShiftStore({ dbPath: ":memory:", memoryPath: "/dev/null/nope/memory.json", journalPath: "/dev/null/nope/journal.json" });
    await expect(broken.recordOmegaMemory("x", ["t"])).resolves.toBe(false);
    await expect(broken.recordOmegaJournal({ runId: "r", jobKey: "j", attempt: 1, status: "started" })).resolves.toBe(false);
    broken.close();
  });

  it("writes a journal record and a memory record when the files are writable", async () => {
    await expect(store.recordOmegaJournal({ runId: RUN, jobKey: "j", attempt: 1, status: "started" })).resolves.toBe(true);
    await expect(store.recordOmegaJournal({ runId: RUN, jobKey: "j", attempt: 1, status: "succeeded", result: { ok: true } })).resolves.toBe(true);
    await expect(store.recordOmegaMemory("bug found", ["shift"])).resolves.toBe(true);
  });
});
