export interface SyncOptions {
  endpoint: string;
  maxRetries: number;
  verbose: boolean;
}

export const DEFAULT_ENDPOINT = "https://api.example.com/v1";
export const DEFAULT_RETRIES = 3;

export function formatUsage(): string {
  return [
    "Usage: fetch-sync [options]",
    "",
    "Options:",
    "  --endpoint <url>     API base URL (default: https://api.example.com/v1)",
    "  --max-retries <n>    Maximum retry attempts on transient errors (default: 3)",
    "  --verbose            Print each request attempt",
  ].join("\n");
}

function parseNonNegativeInt(flag: string, raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} requires a non-negative integer`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${flag} value is out of range`);
  }
  return parsed;
}

export function parseArgs(argv: readonly string[]): SyncOptions {
  let endpoint = DEFAULT_ENDPOINT;
  let maxRetries = DEFAULT_RETRIES;
  let verbose = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--endpoint") {
      const value = argv[++i];
      if (!value) throw new Error("--endpoint requires a URL");
      endpoint = value;
    } else if (arg === "--max-retries") {
      maxRetries = parseNonNegativeInt("--max-retries", argv[++i]);
    } else if (arg === "--verbose") {
      verbose = true;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { endpoint, maxRetries, verbose };
}
