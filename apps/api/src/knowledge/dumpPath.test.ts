import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_DUMP_NAME, resolveDumpPath } from "./dumpPath.js";

describe("resolveDumpPath", () => {
  it("defaults to the standard dump name in the temp directory", () => {
    expect(resolveDumpPath(undefined)).toBe(path.join(os.tmpdir(), DEFAULT_DUMP_NAME));
  });

  it("places a bare json file name inside the given directory", () => {
    expect(resolveDumpPath("custom-dump.json", "/some/dir")).toBe(path.join("/some/dir", "custom-dump.json"));
  });

  it.each([
    "../escape.json",
    "/etc/passwd.json",
    "/tmp/z-anatomy-hierarchy.json",
    "nested/dump.json",
    "..\\escape.json",
    "a..b/../c.json",
    "dump.txt",
    "dump",
    ".hidden.json",
    "",
  ])("rejects %j", (arg) => {
    expect(() => resolveDumpPath(arg, "/some/dir")).toThrow(/Invalid hierarchy dump name/);
  });
});
