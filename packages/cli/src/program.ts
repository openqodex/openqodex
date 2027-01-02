import { resolve } from "node:path";
import { Command, CommanderError, Option } from "commander";
import { OpenQodexError } from "@openqodex/core";
import { EXIT_TOOL_FAILED } from "./exit-codes.js";
import { noteInternalError, offer, takePending } from "./feedback.js";
import { begin, dispatch, recordCommand } from "./telemetry/dispatch.js";

// Public options shown by `openqodex review --help`. Kept in sync with
// flags.ts, commands/scan.ts, and commands/review.ts (checked by unit test).
export const REVIEW_HELP_OPTIONS: readonly { flags: string; description: string }[] = [
  { flags: "--base <ref>", description: "Compare the current change against <ref> instead of upstream or default base" },
  { flags: "--uncommitted", description: "Review only uncommitted working-tree changes against HEAD" },
  { flags: "--tracked-only", description: "Leave untracked files out of the review" },
  { flags: "--committed", description: "Review only committed changes against the base (base..HEAD), ignoring uncommitted edits and untracked files" },
  { flags: "--all", description: "Review the entire repository instead of a diff" },
  { flags: "--reviewer <spec>", description: "Reviewer to run: auto, <tool>[:<model>], or comma-separated side-by-side entries" },
  { flags: "--reviewer-effort <level>", description: "Reasoning effort for the selected reviewer (minimal, low, medium, high, xhigh, max)" },
  { flags: "--reviewer-web <on|off>", description: "Enable or disable the reviewer's web tools for this run" },
  { flags: "--stages <mode>", description: "Review mode for this run: one-step, staged, or auto" },
  { flags: "--deep", description: "Read the source a second time for what the first look missed; takes more time and tokens" },
  { flags: "--reuse", description: "Reopen the last verified report with 0 tokens when the change and policy still match" },
  { flags: "--fresh", description: "Ignore any saved mid-review checkpoint and start a fresh review" },
  { flags: "--timeout <seconds>", description: "Stop the review after <seconds> (default: 1800 for a change, 7200 for --all)" },
  { flags: "--block-on-severity <level>", description: "Block at or above critical, major, minor, nitpick, or info" },
  { flags: "--only <scanners>", description: "Run only the named comma-separated scanners" },
  { flags: "--skip <scanners>", description: "Skip the named comma-separated scanners" },
  { flags: "--no-graph", description: "Disable the code graph for this run" },
  { flags: "--no-install", description: "Do not auto-install missing scanner binaries" },
  { flags: "--offline", description: "Skip network scanners and scanner downloads" },
  { flags: "--instructions <path>", description: "Read owner review instructions from <path>" },
  { flags: "--instructions-ref <ref>", description: "Read owner review instructions from git ref <ref>" },
  { flags: "--intent-file <path>", description: "Read the author's stated intent from <path>" },
  { flags: "--report-dir <dir>", description: "Write all run files into <dir> without reading or writing .openqodex/ in the repo" },
  { flags: "--cwd <dir>", description: "Run as if started in <dir>" },
  { flags: "--config <path>", description: "Use a specific config file instead of .openqodex/config.yaml" },
  { flags: "--format <format>", description: "Output format: terminal, markdown, json, or sarif (default: terminal)" },
  { flags: "--output <path>", description: "Write the rendered report to <path> instead of stdout" },
  { flags: "--no-color", description: "Disable terminal colors" },
  { flags: "--quiet", description: "Suppress progress lines on stderr" },
  { flags: "--verbose", description: "Print full error stacks on internal failures" },
];

const REVIEW_HELP_EXAMPLES = [
  "",
  "Examples:",
  "  openqodex review                          Review your current branch and working tree",
  "  openqodex review --committed              Review only committed changes since the base",
  "  openqodex review --tracked-only           Ignore untracked files for this run",
  "  openqodex review --base main              Compare against main instead of upstream",
  "  openqodex review '#42'                    Review GitHub pull request #42",
  "  openqodex review '!42'                    Review GitLab merge request !42",
  "  openqodex review --all                    Risk-prioritized review of the whole repository",
].join("\n");

type CommandModule = { run: (args: string[]) => Promise<number> };

// Each command is loaded only when it runs, so startup stays fast. `--help`
// shows the seven a person uses (init, review, update, recap, comment, trust, graph); the hidden ones stay callable: hooks, the
// skill, the Action and pre-commit call them (docs/plumbing.md). `scan` is
// what plain `review` does, kept by its own name for released hooks.
const commands: Record<string, { summary: string; usage?: string; hidden?: true; load: () => Promise<CommandModule> }> = {
  init: { summary: "Install OpenQodex into your coding agent", load: () => import("./commands/init.js") },
  review: {
    summary: "Review the current change, or a branch, pull request or merge request",
    usage: "[--agent] [<branch> | #<pr> | !<mr> | <pr or mr link>] [--base <ref>] [options], or --finalize [--run <id> | <path>], or --all",
    load: () => import("./commands/review.js"),
  },
  update: { summary: "Update OpenQodex now, roll back, or turn updates off", load: () => import("./commands/update.js") },
  recap: {
    summary: "Summarize recent local review history across work trees",
    usage: "[--days <n>] [--json] [--forget]",
    load: () => import("./commands/recap.js"),
  },
  comment: {
    summary: "Post or update the local check comment on this branch's open pull request or merge request",
    usage: "[--remote <name>]",
    load: () => import("./commands/comment.js"),
  },
  trust: { summary: "Approve a custom scanner from .openqodex/config.yaml", load: () => import("./commands/trust.js") },
  scan: { summary: "Run the scanners on the current change", hidden: true, load: () => import("./commands/scan.js") },
  doctor: { summary: "Show which scanners are installed", hidden: true, load: () => import("./commands/doctor.js") },
  hook: { summary: "Run as a git hook", hidden: true, load: () => import("./commands/hook.js") },
  guide: { summary: "Print the docs", hidden: true, load: () => import("./commands/guide.js") },
  findings: { summary: "Print items from the last review in full (all prints counted findings; numbered IDs such as 1,2 also select observations and possible issues)", usage: "<numbers | all>", hidden: true, load: () => import("./commands/findings.js") },
  demo: { summary: "Build the demo repo with planted bugs", hidden: true, load: () => import("./commands/demo.js") },
  report: { summary: "Report a problem with OpenQodex as a GitHub issue", hidden: true, load: () => import("./commands/report.js") },
  config: { summary: "Show the project and machine config, or migrate the project config", usage: "[migrate [--write]]", hidden: true, load: () => import("./commands/config.js") },
  graph: {
    summary: "Ask the code graph: who calls this, what it calls, implementers, tests, paths, what a change reaches",
    usage: "<question> [<target>] [--json]; `openqodex graph help` lists the questions",
    load: () => import("./commands/graph.js"),
  },
  // The code graph's tools for an agent, over stdio: `init` registers it
  // with each agent, which starts it; a person never runs it by hand.
  mcp: { summary: "Serve the code graph's questions to an agent as MCP tools, over stdio", usage: "[--repo <dir>]", hidden: true, load: () => import("./commands/mcp.js") },
};

// The hook check must stay silent, report shows its own offer, and the MCP
// server has no terminal: its standard output is the protocol.
const NO_OFFER = new Set(["hook", "report", "mcp"]);

function cwdOf(args: string[]): string {
  const i = args.findIndex((a) => a === "--cwd" || a.startsWith("--cwd="));
  const value = i === -1 ? undefined : args[i].startsWith("--cwd=") ? args[i].slice(6) : args[i + 1];
  return resolve(value ?? process.cwd());
}

// An input or usage problem prints its one line. Anything else is a bug in
// OpenQodex: one line, with the stack only under --verbose.
function reportError(error: unknown, command: string, args: string[]): number {
  if (error instanceof OpenQodexError) {
    process.stderr.write(`openqodex: ${error.message}\n`);
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`openqodex failed: ${message}\n`);
    if (args.includes("--verbose") && error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`);
    noteInternalError(command, args, error);
  }
  return EXIT_TOOL_FAILED;
}

export async function main(argv: string[]): Promise<void> {
  const program = new Command("openqodex")
    .description("Open source AI code review for Claude Code and Codex, before you push.")
    .version(__OPENQODEX_VERSION__, "-v, --version", "Print the version")
    .exitOverride();

  for (const [name, entry] of Object.entries(commands)) {
    const command = program.command(name, { hidden: entry.hidden === true });
    if (entry.usage !== undefined) command.usage(entry.usage);
    if (name === "review") {
      // Display all public review flags in `openqodex review --help` without
      // letting Commander consume them before flags.ts parses command.args.
      const helpOptions = [
        ...REVIEW_HELP_OPTIONS.map((o) => new Option(o.flags, o.description)),
        new Option("-h, --help", "display help for command"),
      ];
      command.configureHelp({ visibleOptions: () => helpOptions }).addHelpText("after", REVIEW_HELP_EXAMPLES);
    }
    command
      .description(entry.summary)
      .allowUnknownOption()
      .allowExcessArguments()
      .action(async (_options: unknown, command: Command) => {
        const trigger = await import("./update/trigger.js");
        trigger.resetUpdateTrigger();
        begin(name, command.args);
        let threw = false;
        let caught: unknown;
        try {
          const mod = await entry.load();
          process.exitCode = await mod.run(command.args);
        } catch (error) {
          threw = true;
          caught = error;
          process.exitCode = reportError(error, name, command.args);
        }
        // The usage data of this command leaves now, before the feedback
        // question, so the question is not in its duration and closing the
        // terminal during it loses nothing.
        try {
          recordCommand({ exitCode: Number(process.exitCode ?? 0), error: caught, threw, interrupted: false });
          dispatch();
        } catch {
          // never a reason to fail
        }
        // At most one offer per run, after the command's own output.
        const problem = takePending();
        if (problem !== null && !NO_OFFER.has(name)) await offer(problem, name, command.args, cwdOf(command.args));
        // Last: the update notices on stderr and, after a review, scan or
        // hook run through the launcher, the detached daily check. On a
        // crashed review, still start the daily update check once so a broken
        // version can update itself.
        if (!threw) trigger.afterCommand(name, command.args);
        else trigger.afterCrash(name, command.args);
      });
  }

  // Hidden: one scanner install, run as a detached process by the toolchain
  // so it keeps going after the command that started it exits.
  program
    .command("__install <tool>", { hidden: true })
    .action(async (tool: string) => {
      const { ADAPTERS, IN_PROCESS, runInstallWorker } = await import("@openqodex/scanners");
      // Only a name from the toolchain reaches the worker: the name becomes a
      // folder under the home folder.
      const known = new Set<string>(["uv", ...ADAPTERS.map((a) => a.source).filter((s) => !IN_PROCESS.has(s))]);
      if (!known.has(tool)) {
        process.stderr.write(`openqodex: unknown tool: ${tool}\n`);
        process.exitCode = EXIT_TOOL_FAILED;
        return;
      }
      process.exitCode = (await runInstallWorker(tool)) === 0 ? 0 : EXIT_TOOL_FAILED;
    });

  // Hidden: the update worker, run as a detached process after a command.
  // It ends by itself; the exit is explicit so no open socket keeps it.
  program.command("__update", { hidden: true }).action(async () => {
    const { runUpdateWorker } = await import("./update/worker.js");
    // It never waits for the commit boundary: when another process holds
    // it, this worker gives up and the next daily check tries again.
    const result = await runUpdateWorker({ anyAge: false, daily: true, wait: 0 });
    process.exit(result.outcome === "failed" ? EXIT_TOOL_FAILED : 0);
  });

  // Hidden: the usage data worker, run as a detached process by a command
  // with its events. It ends by itself; the exit is explicit so no open
  // socket keeps it.
  program.command("__telemetry", { hidden: true }).action(async () => {
    const { runTelemetryWorker } = await import("./telemetry/worker.js");
    await runTelemetryWorker();
    process.exit(0);
  });

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      // Help and version exit 0; every usage error is a tool failure.
      process.exit(error.exitCode === 0 ? 0 : EXIT_TOOL_FAILED);
    }
    throw error;
  }
}
