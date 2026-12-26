import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AuthMode,
  type PromptCacheTtl,
  validateAuthMode,
  validateLocation,
  validateModelId,
  validateProjectId,
  validatePromptCacheTtl,
  validatePublisher,
  validateServiceAccountEmail,
  validateTrackingId,
} from "./validation.js";

export interface BridgeConfig {
  projectId?: string;
  location: string;
  authMode: AuthMode;
  impersonateServiceAccount?: string;
  saKeyPath?: string;
  promptCacheTtl: PromptCacheTtl;
  geminiContextCache?: boolean;
  minCacheTokens?: number;
  fallbackModels?: string[];
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  trackingId?: string;
  port: number;
}

export type ModelProtocol = "gemini" | "anthropic" | "openai-maas" | "imagen";

export interface UserModelDefinition {
  id: string;
  name: string;
  publisher: string;
  protocol: ModelProtocol;
  modalities?: Array<"text" | "image" | "audio" | "video">;
  reasoning?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  description?: string;
}

export const DEFAULT_CONFIG: BridgeConfig = {
  location: "global",
  authMode: "adc",
  promptCacheTtl: "5m",
  port: 8787,
};

export function getConfigDir(overrideDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (overrideDir) {
    return overrideDir;
  }
  if (env.GPB_CONFIG_DIR && env.GPB_CONFIG_DIR.trim()) {
    return env.GPB_CONFIG_DIR.trim();
  }
  return path.join(os.homedir(), ".gemini-platform-bridge");
}

export function getConfigFilePath(configDir?: string, env?: NodeJS.ProcessEnv): string {
  return path.join(getConfigDir(configDir, env), "config.json");
}

export function getUserModelsFilePath(configDir?: string, env?: NodeJS.ProcessEnv): string {
  return path.join(getConfigDir(configDir, env), "models.json");
}

function readJsonFileIfExists(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function parsePort(value: unknown, fallback: number): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(num) || num < 0 || num > 65535) {
    throw new Error(`Invalid port "${String(value)}". Expected an integer between 0 and 65535.`);
  }
  return num;
}

function parseBooleanOption(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "true" || trimmed === "1" || trimmed === "on" || trimmed === "yes") {
      return true;
    }
    if (trimmed === "false" || trimmed === "0" || trimmed === "off" || trimmed === "no") {
      return false;
    }
  }
  return undefined;
}

function parsePositiveIntOption(value: unknown): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Expected positive integer, received "${String(value)}".`);
  }
  return num;
}

function parseFallbackModelsOption(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => validateModelId(v));
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "none" || trimmed === "off") {
      return undefined;
    }
    const items = trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => validateModelId(s));
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

export interface LoadConfigOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  overrides?: Partial<BridgeConfig>;
}

export function loadConfig(options: LoadConfigOptions = {}): BridgeConfig {
  const env = options.env ?? process.env;
  const filePath = getConfigFilePath(options.configDir, env);
  const fileData = readJsonFileIfExists(filePath) ?? {};
  const overrides = options.overrides ?? {};

  const rawProjectId =
    overrides.projectId ??
    env.GOOGLE_CLOUD_PROJECT ??
    env.GCP_PROJECT ??
    env.GPB_PROJECT_ID ??
    (typeof fileData.projectId === "string" ? fileData.projectId : undefined);

  const rawLocation =
    overrides.location ??
    env.GOOGLE_CLOUD_LOCATION ??
    env.GPB_LOCATION ??
    (typeof fileData.location === "string" ? fileData.location : DEFAULT_CONFIG.location);

  const rawAuthMode =
    overrides.authMode ??
    env.GPB_AUTH_MODE ??
    (typeof fileData.authMode === "string" ? fileData.authMode : DEFAULT_CONFIG.authMode);

  const rawImpersonateSa =
    overrides.impersonateServiceAccount ??
    env.GPB_IMPERSONATE_SA ??
    (typeof fileData.impersonateServiceAccount === "string"
      ? fileData.impersonateServiceAccount
      : undefined);

  const rawSaKeyPath =
    overrides.saKeyPath ??
    env.GPB_SA_KEY_PATH ??
    (typeof fileData.saKeyPath === "string" ? fileData.saKeyPath : undefined);

  const rawCacheTtl =
    overrides.promptCacheTtl ??
    env.GPB_CACHE_TTL ??
    (typeof fileData.promptCacheTtl === "string"
      ? fileData.promptCacheTtl
      : DEFAULT_CONFIG.promptCacheTtl);

  const rawTrackingId =
    overrides.trackingId ??
    env.GPB_TRACKING_ID ??
    (typeof fileData.trackingId === "string" ? fileData.trackingId : undefined);

  const geminiContextCache = parseBooleanOption(
    overrides.geminiContextCache ?? env.GPB_GEMINI_CACHE ?? fileData.geminiContextCache
  );

  const minCacheTokens = parsePositiveIntOption(
    overrides.minCacheTokens ?? env.GPB_MIN_CACHE_TOKENS ?? fileData.minCacheTokens
  );

  const fallbackModels = parseFallbackModelsOption(
    overrides.fallbackModels ?? env.GPB_FALLBACK_MODELS ?? fileData.fallbackModels
  );

  const circuitBreakerThreshold = parsePositiveIntOption(
    overrides.circuitBreakerThreshold ?? env.GPB_CB_THRESHOLD ?? fileData.circuitBreakerThreshold
  );

  const circuitBreakerCooldownMs = parsePositiveIntOption(
    overrides.circuitBreakerCooldownMs ??
      env.GPB_CB_COOLDOWN_MS ??
      fileData.circuitBreakerCooldownMs
  );

  const port = parsePort(
    overrides.port ?? env.GPB_PORT ?? fileData.port,
    DEFAULT_CONFIG.port
  );

  const resolved: BridgeConfig = {
    location: validateLocation(rawLocation),
    authMode: validateAuthMode(rawAuthMode),
    promptCacheTtl: validatePromptCacheTtl(rawCacheTtl),
    port,
  };

  if (rawProjectId && rawProjectId.trim()) {
    resolved.projectId = validateProjectId(rawProjectId);
  }
  if (rawImpersonateSa && rawImpersonateSa.trim()) {
    resolved.impersonateServiceAccount = validateServiceAccountEmail(rawImpersonateSa);
  }
  if (rawSaKeyPath && rawSaKeyPath.trim()) {
    resolved.saKeyPath = path.resolve(rawSaKeyPath.trim());
  }
  if (rawTrackingId && rawTrackingId.trim()) {
    resolved.trackingId = validateTrackingId(rawTrackingId);
  }
  if (geminiContextCache !== undefined) {
    resolved.geminiContextCache = geminiContextCache;
  }
  if (minCacheTokens !== undefined) {
    resolved.minCacheTokens = minCacheTokens;
  }
  if (fallbackModels !== undefined) {
    resolved.fallbackModels = fallbackModels;
  }
  if (circuitBreakerThreshold !== undefined) {
    resolved.circuitBreakerThreshold = circuitBreakerThreshold;
  }
  if (circuitBreakerCooldownMs !== undefined) {
    resolved.circuitBreakerCooldownMs = circuitBreakerCooldownMs;
  }

  return resolved;
}

export function saveConfig(
  partial: Partial<BridgeConfig>,
  options: { configDir?: string; env?: NodeJS.ProcessEnv } = {}
): string {
  const env = options.env ?? process.env;
  const dir = getConfigDir(options.configDir, env);
  const filePath = getConfigFilePath(options.configDir, env);
  const existing = readJsonFileIfExists(filePath) ?? {};
  const mergedRaw: Record<string, unknown> = { ...existing, ...partial };

  // Remove explicitly undefined keys so callers can clear optional fields.
  for (const [k, v] of Object.entries(partial)) {
    if (v === undefined) {
      delete mergedRaw[k];
    }
  }

  const validated = loadConfig({
    configDir: options.configDir,
    env: {},
    overrides: mergedRaw as Partial<BridgeConfig>,
  });

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}

const VALID_PROTOCOLS = new Set<ModelProtocol>(["gemini", "anthropic", "openai-maas", "imagen"]);

export function loadUserModels(
  options: { configDir?: string; env?: NodeJS.ProcessEnv } = {}
): UserModelDefinition[] {
  const filePath = getUserModelsFilePath(options.configDir, options.env);
  const parsed = readJsonFileIfExists(filePath);
  if (!parsed) {
    return [];
  }

  const rawList = Array.isArray(parsed.models) ? parsed.models : [];
  const models: UserModelDefinition[] = [];
  for (const item of rawList) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.publisher !== "string") {
      throw new Error(`Invalid entry in ${filePath}: every model requires string "id" and "publisher".`);
    }
    const id = validateModelId(rec.id);
    const publisher = validatePublisher(rec.publisher);
    const protocol: ModelProtocol =
      typeof rec.protocol === "string" && VALID_PROTOCOLS.has(rec.protocol as ModelProtocol)
        ? (rec.protocol as ModelProtocol)
        : publisher === "anthropic"
          ? "anthropic"
          : "gemini";

    models.push({
      id,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id,
      publisher,
      protocol,
      modalities: Array.isArray(rec.modalities)
        ? (rec.modalities.filter((m): m is "text" | "image" | "audio" | "video" =>
            m === "text" || m === "image" || m === "audio" || m === "video"
          ))
        : ["text"],
      reasoning: typeof rec.reasoning === "boolean" ? rec.reasoning : false,
      contextWindow: typeof rec.contextWindow === "number" ? rec.contextWindow : undefined,
      maxOutputTokens: typeof rec.maxOutputTokens === "number" ? rec.maxOutputTokens : undefined,
      description: typeof rec.description === "string" ? rec.description : undefined,
    });
  }

  return models;
}
