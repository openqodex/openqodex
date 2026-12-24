// The reviewer's paths and its configuration folder on Windows (#207), on
// this machine with Windows path rules (node:path's win32) passed in.
//
// Ways it could fail, written before the code:
//  1. A read in a subfolder on Windows is traced as `src\a.ts`, which never
//     matches git's `src/a.ts`, so the file is never counted as read. Or a
//     Linux or macOS name holding a backslash is changed.
//  2. A snapshot named with a trailing separator (a drive root) loses the
//     first character of every path read in it.
//  3. On Windows the reviewer's configuration folder is looked for in the
//     wrong place, so its saved output is never cleaned up and reading it
//     back fails the run: CLAUDE_CONFIG_DIR set in another case is missed, or
//     the POSIX HOME Git Bash sets wins over USERPROFILE, which Claude Code
//     reads. Or Linux and macOS change: USERPROFILE or a lower-case name is
//     read there.
import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeConfigDir } from "../src/agents/claude.js";
import { snapshotRelPath } from "../src/agents/trace.js";

describe("1. the path a read is traced under", () => {
  it("is git's path, with /, for a read in a Windows subfolder", () => {
    expect(snapshotRelPath("C:\\work\\snap", "C:\\work\\snap\\src\\lib\\a.ts", true, win32)).toBe("src/lib/a.ts");
  });
  it("keeps the casing it was read with when names ignore case", () => {
    expect(snapshotRelPath("C:\\work\\snap", "C:\\Work\\Snap\\Src\\A.ts", true, win32)).toBe("Src/A.ts");
  });
  it("is . for the snapshot itself", () => {
    expect(snapshotRelPath("C:\\work\\snap", "C:\\work\\snap", true, win32)).toBe(".");
  });
  it("keeps a backslash in a Linux or macOS name", () => {
    expect(snapshotRelPath("/work/snap", "/work/snap/a\\b.ts", false, posix)).toBe("a\\b.ts");
  });
});

describe("2. a snapshot named with a trailing separator", () => {
  it("keeps every character of the path read in it", () => {
    expect(snapshotRelPath("D:\\", "D:\\src\\a.ts", true, win32)).toBe("src/a.ts");
  });
});

describe("3. the reviewer's configuration folder", () => {
  const snap = "C:\\work\\snap";
  it("on Windows is CLAUDE_CONFIG_DIR set in another case", () => {
    expect(claudeConfigDir(snap, { Claude_Config_Dir: "D:\\cfg\\", USERPROFILE: "C:\\Users\\me" }, "win32", "C:\\fallback")).toBe("D:\\cfg");
  });
  it("on Windows joins a relative CLAUDE_CONFIG_DIR, in another case, to the snapshot", () => {
    expect(claudeConfigDir(snap, { claude_config_dir: "cfg", USERPROFILE: "C:\\Users\\me" }, "win32", "C:\\fallback")).toBe("C:\\work\\snap\\cfg");
  });
  it("on Windows is in USERPROFILE, not the POSIX HOME Git Bash sets", () => {
    expect(claudeConfigDir(snap, { HOME: "/c/Users/me", UserProfile: "C:\\Users\\me" }, "win32", "C:\\fallback")).toBe("C:\\Users\\me\\.claude");
  });
  it("on Linux and macOS is in HOME, whatever USERPROFILE or a lower-case name says", () => {
    expect(claudeConfigDir("/work/snap", { HOME: "/home/me", USERPROFILE: "/elsewhere", claude_config_dir: "/other" }, "linux", "/fallback")).toBe("/home/me/.claude");
  });
  it("on Linux and macOS joins a relative CLAUDE_CONFIG_DIR to the snapshot", () => {
    expect(claudeConfigDir("/work/snap", { HOME: "/home/me", CLAUDE_CONFIG_DIR: "cfg" }, "linux", "/fallback")).toBe("/work/snap/cfg");
  });
  it("with no home in the environment is in the home folder the system names", () => {
    expect(claudeConfigDir("/work/snap", {}, "linux", "/fallback")).toBe("/fallback/.claude");
    expect(claudeConfigDir(snap, {}, "win32", "C:\\fallback")).toBe("C:\\fallback\\.claude");
  });
});
