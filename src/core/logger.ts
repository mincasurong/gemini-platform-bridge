import { redactObject, redactSecrets } from "./dlp.js";

export type LogLevel = "silent" | "error" | "info" | "debug";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  info: 2,
  debug: 3,
};

export interface StructuredLogger {
  readonly level: LogLevel;
  error(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  debug(event: string, fields?: Record<string, unknown>): void;
}

export function parseLogLevel(raw?: string, fallback: LogLevel = "error"): LogLevel {
  if (!raw) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "silent" ||
    normalized === "error" ||
    normalized === "info" ||
    normalized === "debug"
  ) {
    return normalized;
  }
  return fallback;
}

export function createLogger(options: {
  level?: LogLevel;
  env?: NodeJS.ProcessEnv;
  sink?: (line: string) => void;
} = {}): StructuredLogger {
  const level = options.level ?? parseLogLevel((options.env ?? process.env).GPB_LOG_LEVEL, "error");
  const sink = options.sink ?? ((line: string) => process.stderr.write(`${line}\n`));

  const emit = (entryLevel: Exclude<LogLevel, "silent">, event: string, fields?: Record<string, unknown>) => {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[entryLevel]) {
      return;
    }
    const payload = {
      ts: new Date().toISOString(),
      level: entryLevel,
      service: "gemini-platform-bridge",
      event: redactSecrets(event),
      ...(fields ? (redactObject(fields) as Record<string, unknown>) : {}),
    };
    sink(JSON.stringify(payload));
  };

  return {
    level,
    error: (event, fields) => emit("error", event, fields),
    info: (event, fields) => emit("info", event, fields),
    debug: (event, fields) => emit("debug", event, fields),
  };
}
