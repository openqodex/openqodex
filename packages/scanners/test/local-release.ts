// A copy of the built package whose pinned actionlint release is served from
// this machine, for the tests of the install itself: its lock, two installs at
// once, its budget, its checksum. They run with GitHub's downloads down (#309).
//
// Nothing of the installer is replaced. The package reads its pins from the
// toolchain.json beside its code, and starts its install process from the
// openqodex CLI beside it, so a copy of both in a temp folder, with another
// address and checksum in that file, installs from here with the built code.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Toolchain } from "../src/toolchain/table.js";
import { tempDir } from "../../../tests/temp-dirs.mjs";

const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type LocalRelease = {
  scanners: string; // the copy of packages/scanners
  dist: string; // its built entry
  bin: string; // the built CLI beside it, which runs each install
  table: Toolchain; // its pins
  requests: () => number; // downloads asked for so far
  answerAfter: (ready: Promise<unknown>) => void; // holds every later download until `ready`
  close: () => void;
};

/** The caller removes the copy with removeTempDirs() and calls close(). */
export async function localRelease(): Promise<LocalRelease> {
  if (!existsSync(join(packages, "scanners", "dist", "index.js")) || !existsSync(join(packages, "cli", "dist", "bin.js"))) throw new Error("run pnpm build before these tests");
  const root = realpathSync(tempDir("oq-local-release-"));
  const [scanners, cli] = [join(root, "packages", "scanners"), join(root, "packages", "cli")];
  const table = JSON.parse(readFileSync(join(packages, "scanners", "toolchain.json"), "utf8")) as Toolchain;
  const recipe = table.tools.actionlint!;
  if (recipe.method !== "github-release") throw new Error("actionlint is no longer a release download: pick another tool for these tests");

  // The release: an archive that holds one program, which prints its version.
  writeFileSync(join(root, "actionlint"), `#!/bin/sh\necho ${recipe.version}\n`);
  execFileSync("tar", ["-czf", "release.tar.gz", "actionlint"], { cwd: root });
  const archive = readFileSync(join(root, "release.tar.gz"));
  let requests = 0;
  let ready: Promise<unknown> = Promise.resolve();
  const server = createServer((_req, res) => {
    requests += 1;
    void ready.then(() => res.writeHead(200).end(archive));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/actionlint.tar.gz`;
  for (const asset of Object.values(recipe.assets)) Object.assign(asset!, { url, sha256: createHash("sha256").update(archive).digest("hex") });

  for (const [from, to] of [["scanners", scanners], ["cli", cli]] as const) {
    mkdirSync(to, { recursive: true });
    for (const name of ["package.json", "dist", "locks"]) cpSync(join(packages, from, name), join(to, name), { recursive: true });
    writeFileSync(join(to, "toolchain.json"), JSON.stringify(table));
  }
  symlinkSync(join(packages, "scanners", "node_modules"), join(scanners, "node_modules"));
  return {
    scanners,
    dist: join(scanners, "dist", "index.js"),
    bin: join(cli, "dist", "bin.js"),
    table,
    requests: () => requests,
    answerAfter: (promise) => (ready = promise.catch(() => undefined)),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
