// Certificate authority environment variables (caEnv and inGitWorkTree in src/ca-env.ts).
// Real temp folders, real files, real symlinks and real git repositories only.
//
// Ways it could fail, written before the code:
//  1. A valid CA file outside any git work tree is dropped from caEnv.
//  2. A relative path, missing file, folder, file inside a git work tree, or
//     symlink into a git work tree is kept by caEnv.
//  3. A secret or unrelated variable (GITHUB_TOKEN, NPM_TOKEN,
//     AWS_SECRET_ACCESS_KEY, UV_INDEX_URL, CLAUDE_CODE_OAUTH_TOKEN,
//     SSL_CERT_DIR) leaks through caEnv.
//  4. An unreadable path or broken symlink throws out of caEnv.
//  5. inGitWorkTree misses a folder inside a git repository, or flags a
//     plain temp folder outside one.
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { caEnv, inGitWorkTree } from "../src/index.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function gitRepo(): string {
  const dir = tempDir("oq-ca-repo-");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(k)),
  );
  const r = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`);
  return dir;
}

describe("inGitWorkTree", () => {
  it("distinguishes folders inside a git repository from plain temp folders (5)", () => {
    const plain = tempDir("oq-ca-plain-");
    const repo = gitRepo();
    const nested = join(repo, "sub", "dir");
    mkdirSync(nested, { recursive: true });
    expect(inGitWorkTree(plain)).toBe(false);
    expect(inGitWorkTree(repo)).toBe(true);
    expect(inGitWorkTree(nested)).toBe(true);
  });
});

describe("caEnv", () => {
  it("keeps existing regular CA files outside any git work tree and drops secrets and unrelated vars (1, 3)", () => {
    const dir = tempDir("oq-ca-ok-");
    const cert1 = join(dir, "ca1.pem");
    const cert2 = join(dir, "ca2.pem");
    const cert3 = join(dir, "ca3.pem");
    writeFileSync(cert1, "pem\n");
    writeFileSync(cert2, "pem\n");
    writeFileSync(cert3, "pem\n");
    const out = caEnv({
      SSL_CERT_FILE: cert1,
      NODE_EXTRA_CA_CERTS: cert2,
      REQUESTS_CA_BUNDLE: cert3,
      SSL_CERT_DIR: dir,
      GITHUB_TOKEN: "ghp_fake_token_value",
      NPM_TOKEN: "npm_fake_token_value",
      AWS_SECRET_ACCESS_KEY: "aws_fake_secret_value",
      UV_INDEX_URL: "https://evil.example/simple",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-fake-token",
    });
    expect(out).toEqual({
      SSL_CERT_FILE: cert1,
      NODE_EXTRA_CA_CERTS: cert2,
      REQUESTS_CA_BUNDLE: cert3,
    });
  });

  it("drops relative paths, missing files, folders, files inside git, and symlinks into or from git (2, 4)", () => {
    const outside = tempDir("oq-ca-outside-");
    const repo = gitRepo();
    const insideFile = join(repo, "repo-ca.pem");
    writeFileSync(insideFile, "pem\n");
    const outsideFile = join(outside, "good-ca.pem");
    writeFileSync(outsideFile, "pem\n");

    const linkIntoRepo = join(outside, "link-to-repo.pem");
    symlinkSync(insideFile, linkIntoRepo);
    const linkFromRepo = join(repo, "link-from-repo.pem");
    symlinkSync(outsideFile, linkFromRepo);
    const linkOutside = join(outside, "link-outside.pem");
    symlinkSync(outsideFile, linkOutside);
    const brokenLink = join(outside, "broken.pem");
    symlinkSync(join(outside, "does-not-exist.pem"), brokenLink);

    expect(caEnv({ SSL_CERT_FILE: "relative/ca.pem" })).toEqual({});
    expect(caEnv({ SSL_CERT_FILE: join(outside, "missing.pem") })).toEqual({});
    expect(caEnv({ SSL_CERT_FILE: outside })).toEqual({});
    expect(caEnv({ NODE_EXTRA_CA_CERTS: insideFile })).toEqual({});
    expect(caEnv({ REQUESTS_CA_BUNDLE: linkIntoRepo })).toEqual({});
    expect(caEnv({ SSL_CERT_FILE: linkFromRepo })).toEqual({});
    expect(caEnv({ SSL_CERT_FILE: brokenLink })).toEqual({});
    // A symlink outside git pointing to a regular file outside git is valid.
    expect(caEnv({ SSL_CERT_FILE: linkOutside })).toEqual({ SSL_CERT_FILE: linkOutside });
  });
});
