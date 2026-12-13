// Unpacking archives without passing drive letters or full archive paths to
// tar or unzip (#604). Real temporary folders, a real tar/unzip binary behind
// a stand-in recorder on PATH, and Windows path rules via path.win32.
//
// Ways it could fail, written before the code:
//  1. extractArchive passes a full path (such as C:\... on Windows) to tar -f
//     or unzip, which GNU tar under Git for Windows reads as a remote host
//     ("Cannot connect to C: resolve failed").
//  2. extractArchive passes a destination path with a drive letter or
//     backslash to tar -C or unzip -d when both folders share a drive, or
//     passes a drive letter to tar when the folders are on different drives.
//  3. Running tar from inside the archive folder breaks extraction when the
//     destination is a sibling folder, or breaks the path-escape and link
//     safety checks.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { archiveCommands, extractArchive, run, which } from "../src/toolchain/fetch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// A minimal ustar archive with one or more regular files or links.
function tarOf(files: (readonly [string, string] | readonly [string, string, string, string])[]): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text, type = "0", link = ""] of files) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(type, 156);
    header.write(link, 157, 100, "utf8");
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

// A minimal stored (uncompressed) zip archive containing one regular file.
function zipOf(name: string, text: string): Buffer {
  const nameBuf = Buffer.from(name, "utf8");
  const data = Buffer.from(text, "utf8");
  const crc = crc32(data);
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);

  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length + data.length, 16);
  return Buffer.concat([local, data, central, eocd]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

type Call = { cwd: string; args: string[] };

// Places a stand-in wrapper for `tool` first on PATH that logs its working
// directory and arguments as JSON lines, then execs the real binary.
function withRecorder(tool: string, fn: (calls: () => Call[]) => Promise<void>): Promise<void> {
  const real = which(tool);
  if (!real) throw new Error(`${tool} is not on PATH`);
  const dir = tempDir(`oq-rec-${tool}-`);
  const bin = join(dir, "bin");
  const log = join(dir, "calls.jsonl");
  mkdirSync(bin);
  const wrapper = join(bin, tool);
  const script = [
    "#!/bin/sh",
    `${JSON.stringify(process.execPath)} -e 'const fs = require("node:fs"); fs.appendFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");' ${JSON.stringify(log)} "$@"`,
    `exec ${JSON.stringify(real)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(wrapper, script);
  chmodSync(wrapper, 0o755);
  const oldPath = process.env.PATH ?? "";
  process.env.PATH = `${bin}:${oldPath}`;
  const readCalls = (): Call[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Call)
      : [];
  return fn(readCalls).finally(() => {
    process.env.PATH = oldPath;
  });
}

describe("extractArchive stand-in recorder on PATH", () => {
  it("runs tar from the archive folder with a bare file name and relative destination (failure 1 and 3)", async () => {
    const dir = tempDir("oq-extract-tar-");
    // A folder name holding a colon, like a Windows drive prefix.
    const archiveFolder = join(dir, "C:");
    const dest = join(archiveFolder, "unpacked");
    mkdirSync(dest, { recursive: true });
    const archive = join(archiveFolder, "package.tgz");
    writeFileSync(archive, gzipSync(tarOf([["package/hello.txt", "ok\n"]])));

    await withRecorder("tar", async (calls) => {
      await extractArchive(archive, "tar.gz", dest);
      const recorded = calls();
      expect(recorded).toHaveLength(3);
      const expectedCwd = realpathSync(archiveFolder);
      for (const call of recorded) {
        expect(realpathSync(call.cwd)).toBe(expectedCwd);
        // The archive argument right after the -*f flag is the bare file name.
        const fIndex = call.args.findIndex((a) => /^-[a-zA-Z]*f$/.test(a));
        expect(fIndex, JSON.stringify(call.args)).toBeGreaterThanOrEqual(0);
        const archiveArg = call.args[fIndex + 1]!;
        expect(archiveArg).toBe("package.tgz");
        expect(archiveArg).not.toMatch(/[:/\\]/);
      }
      const extractCall = recorded[2]!;
      const cIndex = extractCall.args.indexOf("-C");
      expect(cIndex).toBeGreaterThanOrEqual(0);
      expect(extractCall.args[cIndex + 1]).toBe("unpacked");
    });
    expect(readFileSync(join(dest, "package", "hello.txt"), "utf8")).toBe("ok\n");
  });

  it("extracts into a sibling folder with a relative -C path and bare archive name (failure 3)", async () => {
    const dir = tempDir("oq-extract-sib-");
    const archiveFolder = join(dir, "C:");
    const dest = join(dir, "sibling", "tree");
    mkdirSync(archiveFolder, { recursive: true });
    mkdirSync(dest, { recursive: true });
    const archive = join(archiveFolder, "release.tgz");
    writeFileSync(archive, gzipSync(tarOf([["tool", "bin\n"]])));

    await withRecorder("tar", async (calls) => {
      await extractArchive(archive, "tar.gz", dest);
      const extractCall = calls()[2]!;
      expect(realpathSync(extractCall.cwd)).toBe(realpathSync(archiveFolder));
      expect(extractCall.args).toEqual(["-xzf", "release.tgz", "-C", "../sibling/tree", "--no-same-owner"]);
    });
    expect(readFileSync(join(dest, "tool"), "utf8")).toBe("bin\n");
  });

  it.skipIf(which("unzip") === null)("runs unzip from the archive folder with a bare file name and relative -d (failure 1)", async () => {
    const dir = tempDir("oq-extract-zip-");
    const archiveFolder = join(dir, "C:");
    const dest = join(archiveFolder, "out");
    mkdirSync(dest, { recursive: true });
    const archive = join(archiveFolder, "tool.zip");
    writeFileSync(archive, zipOf("hello.txt", "from-zip\n"));

    await withRecorder("unzip", async (calls) => {
      await extractArchive(archive, "zip", dest);
      const recorded = calls();
      expect(recorded).toHaveLength(3);
      const expectedCwd = realpathSync(archiveFolder);
      for (const call of recorded) {
        expect(realpathSync(call.cwd)).toBe(expectedCwd);
        expect(call.args).toContain("tool.zip");
        for (const arg of call.args) expect(arg).not.toContain(":");
      }
      const extractCall = recorded[2]!;
      expect(extractCall.args).toEqual(["-q", "-o", "tool.zip", "-d", "out"]);
    });
    expect(readFileSync(join(dest, "hello.txt"), "utf8")).toBe("from-zip\n");
  });

  it("extracts via stdinFile when tar reads the archive from stdin (failure 2)", async () => {
    const dir = tempDir("oq-extract-stdin-");
    const archive = join(dir, "pkg.tgz");
    const dest = join(dir, "dest");
    mkdirSync(dest);
    writeFileSync(archive, gzipSync(tarOf([["hello.txt", "via-stdin\n"]])));
    const out = await run("tar", ["-xzf", "-", "--no-same-owner"], { cwd: dest, stdinFile: archive });
    expect(out.code, out.stderr).toBe(0);
    expect(readFileSync(join(dest, "hello.txt"), "utf8")).toBe("via-stdin\n");
  });
});

describe("archiveCommands under Windows path rules (path.win32)", () => {
  it("uses bare archive names and forward-slash relative destinations on the same drive (failures 1 and 2)", () => {
    const archive = "C:\\Users\\me\\.openqodex\\runtime\\0.29.3.tmp-42\\package.tgz";
    const dest = "C:\\Users\\me\\.openqodex\\runtime\\0.29.3.tmp-42\\unpacked";
    const cmds = archiveCommands(archive, "tar.gz", dest, win32);
    expect(cmds.list).toEqual({
      file: "tar",
      args: ["-tzf", "package.tgz"],
      cwd: "C:\\Users\\me\\.openqodex\\runtime\\0.29.3.tmp-42",
    });
    expect(cmds.longList).toEqual({
      file: "tar",
      args: ["-tvzf", "package.tgz"],
      cwd: "C:\\Users\\me\\.openqodex\\runtime\\0.29.3.tmp-42",
    });
    expect(cmds.extract).toEqual({
      file: "tar",
      args: ["-xzf", "package.tgz", "-C", "unpacked", "--no-same-owner"],
      cwd: "C:\\Users\\me\\.openqodex\\runtime\\0.29.3.tmp-42",
    });
    for (const arg of [...cmds.list.args, ...cmds.longList.args, ...cmds.extract.args]) {
      expect(arg).not.toContain(":");
      expect(arg).not.toContain("\\");
    }
  });

  it("uses forward-slash relative destinations for sibling folders on Windows (failure 2)", () => {
    const archive = "C:\\Users\\me\\.openqodex\\custom\\quarantine\\abc123";
    const dest = "C:\\Users\\me\\.openqodex\\custom\\.staging-1\\tree";
    const tarCmds = archiveCommands(archive, "tar.xz", dest, win32);
    expect(tarCmds.extract).toEqual({
      file: "tar",
      args: ["-xJf", "abc123", "-C", "../.staging-1/tree", "--no-same-owner"],
      cwd: "C:\\Users\\me\\.openqodex\\custom\\quarantine",
    });
    const zipCmds = archiveCommands(archive, "zip", dest, win32);
    expect(zipCmds.extract).toEqual({
      file: "unzip",
      args: ["-q", "-o", "abc123", "-d", "../.staging-1/tree"],
      cwd: "C:\\Users\\me\\.openqodex\\custom\\quarantine",
    });
  });

  it("uses '.' when destination equals the archive folder on Windows (failure 2)", () => {
    const cmds = archiveCommands("C:\\tmp\\pkg.tgz", "tar.gz", "C:\\tmp", win32);
    expect(cmds.extract).toEqual({
      file: "tar",
      args: ["-xzf", "pkg.tgz", "-C", ".", "--no-same-owner"],
      cwd: "C:\\tmp",
    });
  });

  it("switches tar cwd to the destination and reads stdin when archive and destination are on different drives (failure 2)", () => {
    const tarCmds = archiveCommands("C:\\tmp\\package.tgz", "tar.gz", "D:\\unpacked", win32);
    expect(tarCmds.list).toEqual({ file: "tar", args: ["-tzf", "package.tgz"], cwd: "C:\\tmp" });
    expect(tarCmds.extract).toEqual({
      file: "tar",
      args: ["-xzf", "-", "--no-same-owner"],
      cwd: "D:\\unpacked",
      stdinFile: "C:\\tmp\\package.tgz",
    });
    for (const arg of [...tarCmds.list.args, ...tarCmds.longList.args, ...tarCmds.extract.args]) {
      expect(arg).not.toContain(":");
    }
    const zipCmds = archiveCommands("C:\\tmp\\tool.zip", "zip", "D:\\unpacked", win32);
    expect(zipCmds.extract).toEqual({
      file: "unzip",
      args: ["-q", "-o", "tool.zip", "-d", "D:/unpacked"],
      cwd: "C:\\tmp",
    });
  });
});
