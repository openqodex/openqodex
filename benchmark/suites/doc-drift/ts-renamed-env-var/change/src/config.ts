export interface ServiceConfig {
  apiUrl: string;
  timeoutMs: number;
  logLevel: "debug" | "info" | "warn" | "error";
}

const VALID_LEVELS = new Set(["debug", "info", "warn", "error"]);

function readPositiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (parsed <= 0) throw new Error(`${name} must be greater than zero`);
  return parsed;
}

export function loadConfig(env: Record<string, string | undefined>): ServiceConfig {
  const apiUrl = env["API_URL"]?.trim() || "https://api.example.com";
  const timeoutMs = readPositiveInt(env, "REQUEST_TIMEOUT_MS", 5000);
  const rawLevel = (env["LOG_LEVEL"]?.trim() || "info").toLowerCase();
  if (!VALID_LEVELS.has(rawLevel)) {
    throw new Error(`Unsupported LOG_LEVEL: ${rawLevel}`);
  }
  return {
    apiUrl,
    timeoutMs,
    logLevel: rawLevel as ServiceConfig["logLevel"],
  };
}
