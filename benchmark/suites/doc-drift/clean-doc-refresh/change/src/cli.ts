export interface ReportOptions {
  format: "text" | "json";
  outputPath: string | null;
  quiet: boolean;
}

export function formatUsage(): string {
  return [
    "Usage: report-gen [options]",
    "",
    "Options:",
    "  --format <text|json>  Output format (default: text)",
    "  --output <path>       Write output to a file instead of stdout",
    "  --quiet               Suppress summary output",
  ].join("\n");
}

export function parseArgs(argv: readonly string[]): ReportOptions {
  let format: "text" | "json" = "text";
  let outputPath: string | null = null;
  let quiet = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--format") {
      const value = argv[++i];
      if (value !== "text" && value !== "json") {
        throw new Error("--format must be text or json");
      }
      format = value;
    } else if (arg === "--output") {
      const value = argv[++i];
      if (!value) throw new Error("--output requires a path");
      outputPath = value;
    } else if (arg === "--quiet") {
      quiet = true;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { format, outputPath, quiet };
}

export function renderSummary(count: number, options: ReportOptions): string {
  if (options.quiet) {
    return "";
  }
  if (options.format === "json") {
    return JSON.stringify({ count });
  }
  return `Processed ${count} items.`;
}
