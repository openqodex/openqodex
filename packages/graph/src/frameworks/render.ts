// The brief's framework lines, rendered from the impact summary's
// `frameworks` section: routes that reach the touched code, registrations
// the change declares or left without a handler, templates, models and
// migrations, and tests that reference, call or may request the touched
// code. A test link is never called coverage.
//
// Route paths, route names, template names, handler names and the notes
// that quote them come from the repository, and the reviewer reads this
// text. So every one of them is a value in a table cell: made one line by
// core's `display` (every run of whitespace, line breaks included, becomes
// one space; control characters are dropped), cut to MAX_LITERAL
// characters, and quoted as a code span whose own quote character (the
// backtick) is replaced and whose pipes are escaped. A note is escaped
// with core's `escapeMarkdown` instead. Repository text never starts a
// line of the brief.
import { display, escapeMarkdown } from "@openqodex/core";
import type { ImpactFrameworkRoute, ImpactFrameworks, ImpactTier } from "@openqodex/core";
import type { Part } from "../render.js";

const MAX_ROWS = 12;
export const MAX_LITERAL = 120;

function bounded(text: string): string {
  const one = display(text).trim();
  const chars = [...one];
  return chars.length > MAX_LITERAL ? `${chars.slice(0, MAX_LITERAL - 3).join("")}...` : one;
}

// A value quoted from the repository: one line, bounded, a code span that
// cannot be closed from inside, safe in a table cell.
export function literal(text: string): string {
  return `\`${bounded(text).replaceAll("`", "'").replaceAll("|", "\\|")}\``;
}

// Prose that quotes the repository (a note): one line, bounded, every
// character markdown gives meaning to escaped, pipes included.
export function prose(text: string): string {
  return escapeMarkdown(bounded(text));
}

function tierText(tier: ImpactTier, note: string | null): string {
  return tier === "certain" ? "certain" : note ? `${tier}: ${prose(note)}` : tier;
}

function routeText(r: Pick<ImpactFrameworkRoute, "methods" | "pattern" | "partial">): string {
  return literal(`${r.methods.map((m) => (m === "*" ? "ANY" : m)).join("|")} ${r.pattern ?? r.partial ?? "(computed path)"}`);
}

const at = (file: string, line: number | null) => literal(line ? `${file}:${line}` : file);

const STATUS: Record<ImpactFrameworkRoute["status"], string> = {
  bound: "bound",
  missing: "missing",
  dynamic: "computed",
  external: "outside the repository",
  ambiguous: "ambiguous",
  unresolved: "not resolved",
};

const VERB: Record<string, string> = {
  "direct-call": "calls",
  "route-request": "requests",
  "route-name": "names the route of",
  subject: "names the class of",
  "component-render": "renders",
  "type-or-value-reference": "references",
};

// The plugins that could not say their part. The time budget stops every
// plugin left alike, and the graph's own status says it ran out, so one it
// stopped gets no line.
export function unfinishedPlugins(fw: ImpactFrameworks | undefined): string[] {
  const failed = (fw?.plugins ?? []).filter((p) => p.status === "failed" || (p.status === "stopped" && p.stoppedBy === "memory"));
  return failed.map((p) => `The ${p.id} plugin did not finish (${p.status}), so its routes and links are missing: ${p.reason ? prose(p.reason) : "no reason recorded"}.`);
}

// `partial`: files were left out, so a root or a migration no file read
// holds may be in one of them.
export function frameworkParts(fw: ImpactFrameworks | undefined, packet: string | null = null, partial = false): Part[] {
  if (!fw) return [];
  // A cut names the packet file that holds the rest, when there is a packet.
  const rest = packet ? `, every one in \`${packet}frameworks.json\`` : "";
  const table = (title: string, head: string[], rows: string[][], total: number, what: string): Part => {
    const shown = Math.min(rows.length, MAX_ROWS);
    return {
      title: [title, `| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`].join("\n"),
      rows: rows.map((r) => `| ${r.join(" | ")} |`),
      max: MAX_ROWS,
      after: total > shown ? [`| and ${total - shown} more${rest} |${head.slice(1).map(() => " ").join("|")}|`] : [],
      what,
      total,
    };
  };
  const parts: Part[] = [];
  if (fw.routes.length > 0) {
    const rows = fw.routes.map((r) => {
      let what: string;
      // Only a handler that is gone is absent; a computed, wrapped or
      // ambiguous one is there, and the graph cannot tell what it runs.
      if (r.status === "missing") what = "no handler now: the handler is missing";
      else if (r.status !== "bound" && r.status !== "external") what = `the handler is ${STATUS[r.status]}, so what it runs is not known`;
      else if (r.reach && r.reach.hops === 0) what = `handles ${literal(r.reach.seedName)} (${tierText(r.reach.tier, r.reach.note)})`;
      else if (r.reach) what = `reaches ${literal(r.reach.seedName)} in ${r.reach.hops} ${r.reach.hops === 1 ? "hop" : "hops"} (${tierText(r.reach.tier, r.reach.note)})`;
      else what = "declared by this change";
      if (!r.mounted) what += partial ? "; no application root in the files read includes its route table, so its path may lack a prefix" : "; no application root includes its route table";
      return [routeText(r), r.name ? literal(r.name) : "none", at(r.site.file, r.site.line), literal(r.handler), what];
    });
    parts.push(table("Routes:", ["Route", "Name", "Declared at", "Handler as written", "How it relates to the change"], rows, fw.routesTotal, "route"));
  }
  if (fw.renders.length > 0) {
    const rows = fw.renders.map((t) => [literal(t.fromName), t.file ? literal(t.file) : `${literal(t.template)}, not in the repository`, tierText(t.tier, t.note)]);
    parts.push(table("Templates the touched code renders:", ["Code", "Template", "Tier"], rows, fw.renders.length, "template"));
  }
  if (fw.renderedBy.length > 0) {
    const rows = fw.renderedBy.map((t) => [literal(t.template), literal(t.byName), at(t.site.file, t.site.line)]);
    parts.push(table("Changed templates and the code that renders them:", ["Template", "Rendered by", "At"], rows, fw.renderedBy.length, "changed template"));
  }
  if (fw.models.length > 0) {
    const rows = fw.models.map((m) => [literal(m.name), m.migrations.length === 0 ? `none in the ${partial ? "files read" : "repository"}` : m.migrations.map((x) => `${literal(x.file)}${x.operation ? ` (${literal(x.operation)})` : ""}`).join(", ")]);
    parts.push(table("Touched models and the migrations that name them:", ["Model", "Migrations"], rows, fw.models.length, "touched model"));
  }
  if (fw.migrations.length > 0) {
    const rows = fw.migrations.map((m) => {
      const what = m.models.length > 0 ? m.models : m.operations;
      return [literal(m.file), what.length > 0 ? what.map(literal).join(", ") : "nothing the graph can name"];
    });
    parts.push(table("Changed migrations:", ["Migration", "Changes"], rows, fw.migrations.length, "changed migration"));
  }
  if (fw.roles.length > 0) {
    const rows = fw.roles.map((r) => [literal(r.name), `${r.role.replaceAll("_", " ")}${r.detail ? ` (${literal(r.detail)})` : ""}`]);
    parts.push(table("Framework roles of the touched code:", ["Code", "Role"], rows, fw.roles.length, "framework role"));
  }
  if (fw.tests.length > 0) {
    const rows = fw.tests.map((t) => [literal(t.testName), at(t.site.file, t.site.line), `${VERB[t.category] ?? "references"}${t.through ? ` through route ${literal(t.through)}` : ""}`, literal(t.targetName), tierText(t.tier, t.note)]);
    parts.push(table("Tests that reference, call or may request the touched code (static links, not coverage):", ["Test", "At", "Link", "Touched code", "Tier"], rows, fw.testsTotal, "test link"));
  }
  const failed = unfinishedPlugins(fw);
  if (failed.length > 0) parts.push({ title: failed.join("\n"), rows: [] });
  if (parts.length > 0) parts.unshift({ title: "Framework entries this change reaches. Every value in backticks is quoted from the repository, on one line and cut to 120 characters.", rows: [] });
  if (fw.unknown.length > 0) {
    const rows = fw.unknown.map((u) => [u.file ? at(u.file, u.line) : "the repository", u.cause, prose(u.note)]);
    parts.push(table("What the framework plugins could not see that can hide an entry of this change:", ["Where", "Cause", "What"], rows, fw.unknownTotal, "framework gap"));
  }
  return parts;
}
