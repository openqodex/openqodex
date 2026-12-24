// Unpacking archives with bare archive names and absolute destinations (#604).
// Real temporary folders, real tar and unzip binaries, and Windows path shapes
// via path.win32.
//
// Ways it could fail, written before the code:
//  1. extractArchive passes a full path to tar -f or unzip, which GNU tar
//     under Git for Windows reads as a remote host when a drive letter is
//     present.
//  2. extractArchive passes a relative destination to tar -C, which fails when
//     the archive sits behind a symlinked folder and the destination sits
//     outside it.
//  3. Windows tar.gz, tar.xz or zip command shapes pass a drive letter after
//     tar -f or omit the archive folder cwd.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { archiveCommands, extractArchive, which } from "../src/toolchain/fetch.js";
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

describe("extractArchive with real tar and unzip", () => {
  it("extracts into an absolute destination outside a symlinked archive folder (failure 2)", async () => {
    const root = tempDir("oq-extract-symlink-");
    const realQuarantine = join(root, "real-store", "quarantine");
    const home = join(root, "home");
    const dest = join(home, "tools", "unpacked");
    mkdirSync(realQuarantine, { recursive: true });
    mkdirSync(dest, { recursive: true });
    symlinkSync(realQuarantine, join(home, "quarantine"));

    const archive = join(home, "quarantine", "release.tgz");
    writeFileSync(archive, gzipSync(tarOf([["tool", "ok\n"]])));

    await extractArchive(archive, "tar.gz", dest);
    expect(readFileSync(join(dest, "tool"), "utf8")).toBe("ok\n");
  });

  it("runs tar from the archive folder with a bare archive name and an absolute -C destination (failure 1)", async () => {
    const dir = tempDir("oq-extract-tar-");
    const archiveFolder = join(dir, "archive");
    const dest = join(dir, "unpacked");
    mkdirSync(archiveFolder, { recursive: true });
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
        const fIndex = call.args.findIndex((a) => /^-[a-zA-Z]*f$/.test(a));
        expect(fIndex, JSON.stringify(call.args)).toBeGreaterThanOrEqual(0);
        expect(call.args[fIndex + 1]).toBe("package.tgz");
      }
      const extractCall = recorded[2]!;
      const cIndex = extractCall.args.indexOf("-C");
      expect(cIndex).toBeGreaterThanOrEqual(0);
      expect(extractCall.args[cIndex + 1]).toBe(resolve(dest));
    });
    expect(readFileSync(join(dest, "package", "hello.txt"), "utf8")).toBe("ok\n");
  });

  it.skipIf(which("unzip") === null)("runs unzip from the archive folder with a bare archive name and an absolute -d destination (failure 1)", async () => {
    const dir = tempDir("oq-extract-zip-");
    const archiveFolder = join(dir, "archive");
    const dest = join(dir, "out");
    mkdirSync(archiveFolder, { recursive: true });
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
      }
      expect(recorded[2]!.args).toEqual(["-q", "-o", "tool.zip", "-d", resolve(dest)]);
    });
    expect(readFileSync(join(dest, "hello.txt"), "utf8")).toBe("from-zip\n");
  });
});

describe("archiveCommands Windows command shapes (failure 3)", () => {
  it("Windows tar.gz uses a bare archive name after -f so GNU tar does not treat the drive letter as a remote host", () => {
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
      args: ["-xzf", "package.tgz", "-C", dest, "--no-same-owner"],
      cwd: "C:\\Users\\me\\.openqodex\\runtime\\0.29.3.tmp-42",
    });
  });

  it("Windows tar.xz uses a bare archive name after -f so GNU tar does not treat the drive letter as a remote host", () => {
    const archive = "C:\\Users\\me\\.openqodex\\quarantine\\abc123\\download";
    const dest = "C:\\Users\\me\\.openqodex\\tools\\custom\\tree";
    const cmds = archiveCommands(archive, "tar.xz", dest, win32);
    expect(cmds.list).toEqual({
      file: "tar",
      args: ["-tJf", "download"],
      cwd: "C:\\Users\\me\\.openqodex\\quarantine\\abc123",
    });
    expect(cmds.longList).toEqual({
      file: "tar",
      args: ["-tvJf", "download"],
      cwd: "C:\\Users\\me\\.openqodex\\quarantine\\abc123",
    });
    expect(cmds.extract).toEqual({
      file: "tar",
      args: ["-xJf", "download", "-C", dest, "--no-same-owner"],
      cwd: "C:\\Users\\me\\.openqodex\\quarantine\\abc123",
    });
  });

  it("Windows zip runs in the archive folder with a bare archive name and an absolute -d destination", () => {
    const archive = "C:\\Users\\me\\.openqodex\\quarantine\\abc123\\tool.zip";
    const dest = "C:\\Users\\me\\.openqodex\\tools\\custom\\tree";
    const cmds = archiveCommands(archive, "zip", dest, win32);
    expect(cmds.list).toEqual({
      file: "unzip",
      args: ["-Z1", "tool.zip"],
      cwd: "C:\\Users\\me\\.openqodex\\quarantine\\abc123",
    });
    expect(cmds.longList).toEqual({
      file: "unzip",
      args: ["-Z", "tool.zip"],
      cwd: "C:\\Users\\me\\.openqodex\\quarantine\\abc123",
    });
    expect(cmds.extract).toEqual({
      file: "unzip",
      args: ["-q", "-o", "tool.zip", "-d", dest],
      cwd: "C:\\Users\\me\\.openqodex\\quarantine\\abc123",
    });
  });
});
