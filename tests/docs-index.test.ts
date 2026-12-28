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
//  7. A line that opens with three backticks and holds more backticks later
//     opens a fence, so the prose after it is lost.
//  8. An indented `## ` heading does not end the page's opening section.
//  9. A heading with a paragraph directly below it makes one block, so the
//     paragraph is skipped.
// 10. An ordered list written `1)` is read as prose.
// 11. An escaped backtick opens a code span and hides a sentence end.
// 12. Two escaped backticks are read as a code span.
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

it("7. a line with backticks after its opening three is not a fence", () => {
  expect(lineFor("```x``` opens this. More.")).toBe("- [Page](page.md): ```x``` opens this.");
});

it("8. an indented `## ` heading ends the opening section", () => {
  expect(lineFor("  ## Later\n\nAfter the heading. More.")).toBe("- [Page](page.md)");
});

it("9. a heading with a paragraph directly below it does not hide the paragraph", () => {
  expect(lineFor("### Intro\nThe real prose. More.")).toBe("- [Page](page.md): The real prose.");
});

it("10. an ordered list written `1)` is not prose", () => {
  expect(lineFor("1) A list item. More.\n\nThe real prose. More.")).toBe("- [Page](page.md): The real prose.");
});

it("11. an escaped backtick does not open a code span", () => {
  expect(lineFor("Escaped \\` here. Then `code`. More.")).toBe("- [Page](page.md): Escaped \\` here.");
});

it("12. two escaped backticks are not a code span", () => {
  expect(lineFor("Use \\`a. b\\` here.")).toBe("- [Page](page.md): Use \\`a.");
});

it("13. an escaped backslash before a backtick still opens a code span", () => {
  expect(lineFor("Keep \\\\`a. b` together. More.")).toBe("- [Page](page.md): Keep \\\\`a. b` together.");
});

it("14. index.md supplies the full opening paragraph as the blockquote lead and its second paragraph below it, while keeping page bullets to one sentence", () => {
  const root = tempDir("oq-docs-index-");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "docs"));
  copyFileSync(script, join(root, "scripts", "docs-index.mjs"));
  writeFileSync(
    join(root, "docs", "index.md"),
    "# OpenQodex docs\n\nFirst sentence. Second sentence.\n\nSecond paragraph note.\n\nThird paragraph.\n\n## More\n",
  );
  execFileSync(process.execPath, [join(root, "scripts", "docs-index.mjs")], { encoding: "utf8" });
  const out = readFileSync(join(root, "docs", "llms.txt"), "utf8");
  expect(out).toBe(
    "# OpenQodex docs\n\n> First sentence. Second sentence.\n\nSecond paragraph note.\n\n- [OpenQodex docs](index.md): First sentence.\n",
  );
});
