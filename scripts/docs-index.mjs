// Writes docs/llms.txt: one line per page in docs/, so agents can find them.
// The opening paragraph of index.md heads the file (with its second opening
// paragraph below it when present). The pages in FIRST come next, then every
// other page by file name. Each line carries the first sentence of the page's
// first paragraph: the first prose paragraph before the page's first `## `
// heading, skipping one that says "by hand". A page with no such paragraph
// gets its title only.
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

// The prose paragraphs between the title and the first `## ` heading. Fenced
// code, with backticks or tildes, is left out whole, and a `## ` line inside
// it is not a heading. A line of three backticks followed by another backtick
// is inline code, not a fence. A heading, indented by up to three spaces, ends
// the block before it. A block that opens with a list marker, a table, a quote
// or HTML is not prose.
function openingParagraphs(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = opening && !(opening[1][0] === "`" && opening[2].includes("`")) ? opening[1] : undefined;
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      kept.push("");
    } else if (marker) {
      fence = marker;
      kept.push("");
    } else if (/^ {0,3}## /.test(line)) break;
    else if (/^ {0,3}#{1,6}(\s|$)/.test(line)) kept.push("");
    else kept.push(line);
  }
  return kept
    .join("\n")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter((block) => block && !/^(#|[-*+]\s|\||>|<|\d+[.)]\s)/.test(block) && !block.includes("by hand"));
}

const firstParagraph = (text) => openingParagraphs(text)[0] ?? "";
const unwrap = (paragraph) => paragraph.replace(/\s*\n\s*/g, " ");

// The text up to the first full stop or question mark that is followed by a
// space or the end of the paragraph, outside a code span. A code span opens
// with a run of backticks and closes with the next run of the same length. A
// run with no such closing run is plain text, and so is an escaped backtick.
function firstSentence(paragraph) {
  const text = unwrap(paragraph);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && (text[i + 1] === "\\" || text[i + 1] === "`")) i++;
    else if (text[i] === "`") {
      const open = /^`+/.exec(text.slice(i))[0].length;
      const close = new RegExp(`(?<!\`)\`{${open}}(?!\`)`).exec(text.slice(i + open));
      i += open - 1 + (close ? close.index + open : 0);
    } else if (/[.?]/.test(text[i]) && (i + 1 === text.length || text[i + 1] === " ")) return text.slice(0, i + 1);
  }
  return text;
}

const summary = (page) => firstSentence(firstParagraph(readFileSync(join(docs, page), "utf8")));

const lines = ["# OpenQodex docs", ""];
const intro = pages.includes("index.md") ? openingParagraphs(readFileSync(join(docs, "index.md"), "utf8")) : [];
if (intro[0]) lines.push(`> ${unwrap(intro[0])}`, "");
if (intro[1]) lines.push(unwrap(intro[1]), "");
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
