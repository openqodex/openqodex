// Writes docs/llms.txt: one line per page in docs/, so agents can find them.
// The first sentence of index.md heads the file. The pages in FIRST come
// next, then every other page by file name. Each line carries the first
// sentence of the page's first paragraph: the first prose paragraph before
// the page's first `## ` heading, skipping one that says "by hand". A page
// with no such paragraph gets its title only.
// `--check` writes nothing and fails when the committed file differs.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const docs = join(root, "docs");
const target = join(docs, "llms.txt");
const check = process.argv.includes("--check");
const FIRST = ["index.md", "for-agents.md", "faq.md", "quickstart.md", "github-action.md", "library.md"];

const pages = existsSync(docs) ? readdirSync(docs).filter((name) => name.endsWith(".md")).sort() : [];
const ordered = [...FIRST.filter((name) => pages.includes(name)), ...pages.filter((name) => !FIRST.includes(name))];

// The paragraphs between the title and the first `## ` heading, with fenced
// code left out whole. A block that opens with a heading, a list marker, a
// table, a quote or HTML is not prose.
function firstParagraph(text) {
  const body = text.split("\n## ")[0].split("\n").filter((line) => !line.startsWith("# "));
  const prose = body.join("\n").replace(/^```[\s\S]*?^```[^\n]*$/gm, "");
  const blocks = prose.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  return blocks.find((block) => !/^(#|[-*+]\s|\||>|<|\d+\.\s)/.test(block) && !block.includes("by hand")) ?? "";
}

// The text up to the first full stop or question mark that is followed by a
// space or the end of the paragraph, outside a code span. A code span opens
// with a run of backticks and closes with a run of the same length.
function firstSentence(paragraph) {
  const text = paragraph.replace(/\s*\n\s*/g, " ");
  let fence = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      if (fence === 0) fence = run;
      else if (fence === run) fence = 0;
      i += run - 1;
    } else if (fence === 0 && /[.?]/.test(text[i]) && (i + 1 === text.length || text[i + 1] === " ")) return text.slice(0, i + 1);
  }
  return text;
}

const summary = (page) => firstSentence(firstParagraph(readFileSync(join(docs, page), "utf8")));

const lines = ["# OpenQodex docs", ""];
const lead = pages.includes("index.md") ? summary("index.md") : "";
if (lead) lines.push(`> ${lead}`, "");
for (const page of ordered) {
  const text = readFileSync(join(docs, page), "utf8");
  const heading = text.split("\n").find((line) => line.startsWith("# "));
  const title = heading ? heading.slice(2).trim() : page.replace(/\.md$/, "");
  const sentence = summary(page);
  lines.push(sentence ? `- [${title}](${page}): ${sentence}` : `- [${title}](${page})`);
}
const expected = `${lines.join("\n")}\n`;

if (check) {
  const committed = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (committed !== expected) {
    console.error("docs/llms.txt is out of date: run pnpm docs:index and commit the result.");
    process.exit(1);
  }
  console.log(`ok: docs/llms.txt lists ${ordered.length} page(s)`);
} else {
  mkdirSync(docs, { recursive: true });
  writeFileSync(target, expected);
  console.log(`docs/llms.txt lists ${ordered.length} page(s)`);
}
