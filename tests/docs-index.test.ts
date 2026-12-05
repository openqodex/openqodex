// The page summaries scripts/docs-index.mjs writes into docs/llms.txt.
//
// Ways it could fail, written before the code:
//  1. A `## ` line inside a fenced example ends the page's opening section,
//     so the prose after the fence is lost.
//  2. A fence made of tildes is read as prose, so a command from it becomes
//     the page's summary.
//  3. A blank line inside a fence splits it, so a command after the blank
//     line becomes the page's summary.
//  4. An unmatched backtick hides every later sentence end, so the summary is
//     the whole paragraph.
//  5. A full stop inside a double-backtick code span ends the sentence.
//  6. A paragraph that opens with emphasis is read as a list and skipped.
//
// The script finds docs/ beside its own folder, so each test runs a copy of
// it in a temporary repository with its own docs/.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "./temp-dirs.mjs";

afterAll(removeTempDirs);

const script = join(dirname(dirname(fileURLToPath(import.meta.url))), "scripts", "docs-index.mjs");

// The llms.txt line for one page whose text is `body`.
function lineFor(body: string): string {
  const root = tempDir("oq-docs-index-");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "docs"));
  copyFileSync(script, join(root, "scripts", "docs-index.mjs"));
  writeFileSync(join(root, "docs", "page.md"), `# Page\n\n${body}\n`);
  execFileSync(process.execPath, [join(root, "scripts", "docs-index.mjs")], { encoding: "utf8" });
  const line = readFileSync(join(root, "docs", "llms.txt"), "utf8").split("\n").find((l) => l.startsWith("- [Page](page.md)"));
  return line ?? "";
}

it("1. a `## ` line inside a fence is not a heading", () => {
  expect(lineFor("```\n## not a heading\n```\n\nThe real prose. More.")).toBe("- [Page](page.md): The real prose.");
});

it("2. a tilde fence is left out", () => {
  expect(lineFor("~~~\nrun this. Now\n~~~\n\nThe real prose. More.")).toBe("- [Page](page.md): The real prose.");
});

it("3. a blank line inside a fence does not split it", () => {
  expect(lineFor("```\nfirst\n\nrun this. Now\n```\n\nThe real prose. More.")).toBe("- [Page](page.md): The real prose.");
});

it("4. an unmatched backtick does not hide the sentence end", () => {
  expect(lineFor("A stray ` mark. More text.")).toBe("- [Page](page.md): A stray ` mark.");
});

it("5. a full stop inside a double-backtick span does not end the sentence", () => {
  expect(lineFor("Use ``a. b`` here. More.")).toBe("- [Page](page.md): Use ``a. b`` here.");
});

it("6. a paragraph that opens with emphasis is prose", () => {
  expect(lineFor("*Emphasis* opens this. More.")).toBe("- [Page](page.md): *Emphasis* opens this.");
});
