import {
  discoverPlatformModels,
  type DiscoverModelsOptions,
} from "../catalog/discovery.js";
import { type CatalogModel, getMergedCatalog } from "../catalog/public-models.js";
import {
  type BridgeConfig,
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
} from "../core/config.js";
import { formatSafeError } from "../core/dlp.js";
import {
  validateAuthMode,
  validateLocation,
  validateModelId,
  validateProjectId,
  validatePromptCacheTtl,
  validateServiceAccountEmail,
  validateTrackingId,
} from "../core/validation.js";
import { DEFAULT_MIN_CACHE_TOKENS } from "../protocols/context-cache.js";
import { type RunningBridgeServer, startBridgeServer } from "../server/router.js";

/**
 * Structural Pi ExtensionAPI subset so this package compiles standalone without bundling
 * Pi host packages in `dependencies`.
 */
export interface PiUiContext {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  select?(title: string, options: string[]): Promise<string | undefined>;
  input?(title: string, placeholder?: string): Promise<string | undefined>;
}

export interface PiCommandContext {
  ui: PiUiContext;
}

export interface PiExtensionAPI {
  registerProvider(name: string, config: Record<string, unknown>): void;
  registerCommand(
    name: string,
    spec: {
      description: string;
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    }
  ): void;
  on?(event: string, handler: (...args: unknown[]) => unknown): void;
}

export interface ParsedSetupFlags {
  projectId?: string;
  location?: string;
  authMode?: BridgeConfig["authMode"];
  impersonateServiceAccount?: string;
  saKeyPath?: string;
  promptCacheTtl?: BridgeConfig["promptCacheTtl"];
  geminiContextCache?: boolean;
  fallbackModels?: string[];
  clearFallbackModels?: boolean;
  trackingId?: string;
  clearTrackingId?: boolean;
  discover?: boolean;
  reset?: boolean;
  hasAnyFlag: boolean;
}

function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens;
}

export function parseGcpSetupArgs(args: string): ParsedSetupFlags {
  const tokens = tokenizeArgs(args.trim());
  const out: ParsedSetupFlags = { hasAnyFlag: false };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const nextValue = (): string => {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error(`Flag ${token} requires a value.`);
      }
      i += 1;
      return val;
    };

    switch (token) {
      case "--project":
        out.projectId = validateProjectId(nextValue());
        out.hasAnyFlag = true;
        break;
      case "--location":
        out.location = validateLocation(nextValue());
        out.hasAnyFlag = true;
        break;
      case "--auth":
        out.authMode = validateAuthMode(nextValue());
        out.hasAnyFlag = true;
        break;
      case "--impersonate-sa":
        out.impersonateServiceAccount = validateServiceAccountEmail(nextValue());
        out.hasAnyFlag = true;
        break;
      case "--sa-key":
        out.saKeyPath = nextValue();
        out.hasAnyFlag = true;
        break;
      case "--cache-ttl":
        out.promptCacheTtl = validatePromptCacheTtl(nextValue());
        out.hasAnyFlag = true;
        break;
      case "--gemini-cache": {
        const val = nextValue().trim().toLowerCase();
        if (val === "on" || val === "true") {
          out.geminiContextCache = true;
        } else if (val === "off" || val === "false") {
          out.geminiContextCache = false;
        } else {
          throw new Error('--gemini-cache expects "on" or "off".');
        }
        out.hasAnyFlag = true;
        break;
      }
      case "--fallback-models": {
        const val = nextValue().trim();
        if (val === "none" || val === "off") {
          out.clearFallbackModels = true;
        } else {
          out.fallbackModels = val
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => validateModelId(s));
        }
        out.hasAnyFlag = true;
        break;
      }
      case "--tracking-id": {
        const val = nextValue();
        if (val === "none" || val === "off") {
          out.clearTrackingId = true;
        } else {
          out.trackingId = validateTrackingId(val);
        }
        out.hasAnyFlag = true;
        break;
      }
      case "--discover":
        out.discover = true;
        out.hasAnyFlag = true;
        break;
      case "--reset":
        out.reset = true;
        out.hasAnyFlag = true;
        break;
      default:
        throw new Error(
          `Unknown flag "${token}". Supported: --project, --location, --auth, --impersonate-sa, --sa-key, --cache-ttl, --gemini-cache, --fallback-models, --tracking-id, --discover, --reset.`
        );
    }
  }

  return out;
}

export function buildConfigUpdatesFromFlags(parsed: ParsedSetupFlags): Partial<BridgeConfig> {
  const next: Partial<BridgeConfig> = parsed.reset
    ? {
        ...DEFAULT_CONFIG,
        projectId: undefined,
        impersonateServiceAccount: undefined,
        saKeyPath: undefined,
        trackingId: undefined,
      }
    : {};

  if (parsed.projectId !== undefined) next.projectId = parsed.projectId;
  if (parsed.location !== undefined) next.location = parsed.location;
  if (parsed.authMode !== undefined) next.authMode = parsed.authMode;
  if (parsed.impersonateServiceAccount !== undefined) {
    next.impersonateServiceAccount = parsed.impersonateServiceAccount;
  }
  if (parsed.saKeyPath !== undefined) next.saKeyPath = parsed.saKeyPath;
  if (parsed.promptCacheTtl !== undefined) next.promptCacheTtl = parsed.promptCacheTtl;
  if (parsed.geminiContextCache !== undefined) {
    next.geminiContextCache = parsed.geminiContextCache;
  }
  if (parsed.clearFallbackModels) next.fallbackModels = undefined;
  if (parsed.fallbackModels !== undefined) next.fallbackModels = parsed.fallbackModels;
  if (parsed.clearTrackingId) next.trackingId = undefined;
  if (parsed.trackingId !== undefined) next.trackingId = parsed.trackingId;
  return next;
}

export function formatSetupSummary(config: BridgeConfig): string {
  const geminiCacheActive =
    config.promptCacheTtl !== "off" && config.geminiContextCache !== false;
  const lines = [
    "Google Cloud Gemini platform configuration:",
    `  Project:     ${config.projectId ?? "(not set)"}`,
    `  Location:    ${config.location} (global | us | eu | regional)`,
    `  Auth Mode:   ${config.authMode} (fail-closed)`,
    ...(config.authMode === "impersonate"
      ? [`  Target SA:   ${config.impersonateServiceAccount ?? "(not set)"}`]
      : []),
    ...(config.authMode === "sa-key"
      ? [`  SA Key Path: ${config.saKeyPath ?? "(not set)"}`]
      : []),
    `  Cache TTL:   ${config.promptCacheTtl} (cachedContents: ${geminiCacheActive ? `on >=${config.minCacheTokens ?? DEFAULT_MIN_CACHE_TOKENS} tok` : "off"})`,
    `  Fallbacks:   ${config.fallbackModels?.length ? config.fallbackModels.join(" -> ") : "(none)"}`,
    `  Tracking ID: ${config.trackingId ?? "(none)"}`,
  ];
  return lines.join("\n");
}

async function promptInteractiveConfigUpdates(
  current: BridgeConfig,
  ui: PiUiContext
): Promise<Partial<BridgeConfig> | undefined> {
  if (!ui.select || !ui.input) {
    return undefined;
  }

  const action = await ui.select(formatSetupSummary(current), [
    "Keep current settings",
    "Set GCP Project ID",
    "Set Location (global / us / eu / regional)",
    "Set Auth Mode (adc / impersonate / sa-key)",
    "Set Prompt Cache TTL (5m / 1h / off)",
    "Set Usage Attribution Tracking ID",
  ]);

  if (!action || action === "Keep current settings") {
    return undefined;
  }

  const updates: Partial<BridgeConfig> = {};
  if (action === "Set GCP Project ID") {
    const val = await ui.input("Enter GCP Project ID", current.projectId ?? "your-gcp-project-id");
    if (val) updates.projectId = validateProjectId(val);
  } else if (action.startsWith("Set Location")) {
    const choice = await ui.select("Select Gemini platform location", [
      "global",
      "us",
      "eu",
      "us-central1",
      "europe-west4",
      "asia-northeast3",
      "Custom regional endpoint...",
    ]);
    if (choice === "Custom regional endpoint...") {
      const custom = await ui.input("Enter regional location (e.g. us-east4)", current.location);
      if (custom) updates.location = validateLocation(custom);
    } else if (choice) {
      updates.location = validateLocation(choice);
    }
  } else if (action.startsWith("Set Auth Mode")) {
    const mode = await ui.select("Select fail-closed Auth Mode", ["adc", "impersonate", "sa-key"]);
    if (mode) {
      updates.authMode = validateAuthMode(mode);
      if (updates.authMode === "impersonate") {
        const sa = await ui.input(
          "Enter target Service Account email",
          current.impersonateServiceAccount ??
            "gemini-runner@your-gcp-project-id.iam.gserviceaccount.com"
        );
        if (sa) updates.impersonateServiceAccount = validateServiceAccountEmail(sa);
      } else if (updates.authMode === "sa-key") {
        const keyPath = await ui.input(
          "Enter path to Service Account JSON key",
          current.saKeyPath ?? ""
        );
        if (keyPath) updates.saKeyPath = keyPath;
      }
    }
  } else if (action.startsWith("Set Prompt Cache TTL")) {
    const ttl = await ui.select("Select Anthropic Prompt Cache TTL", ["5m", "1h", "off"]);
    if (ttl) updates.promptCacheTtl = validatePromptCacheTtl(ttl);
  } else if (action.startsWith("Set Usage Attribution Tracking ID")) {
    const tid = await ui.input(
      "Enter Tracking ID (leave empty or type 'off' to clear)",
      current.trackingId ?? ""
    );
    if (tid !== undefined) {
      updates.trackingId =
        !tid.trim() || tid.trim() === "off" ? undefined : validateTrackingId(tid);
    }
  }

  return Object.keys(updates).length > 0 ? updates : undefined;
}

function toPiChatModels(catalog: readonly CatalogModel[]): Array<Record<string, unknown>> {
  return catalog
    .filter((m) => m.outputModalities.includes("text"))
    .map((m) => ({
      type: "chat",
      id: m.id,
      name: m.name,
      reasoning: m.reasoning,
      input: m.modalities.includes("image") ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextWindow,
      maxTokens: m.maxOutputTokens || 8192,
    }));
}

function registerPiProvider(
  pi: PiExtensionAPI,
  baseUrl: string,
  bearerToken: string,
  catalog: readonly CatalogModel[],
  refreshModels: (context?: { signal?: AbortSignal }) => Promise<Array<Record<string, unknown>>>
): void {
  pi.registerProvider("gemini-platform", {
    name: "Google Cloud Gemini platform (gpb)",
    baseUrl: `${baseUrl}/v1`,
    apiKey: bearerToken,
    api: "openai-completions",
    models: toPiChatModels(catalog),
    refreshModels,
  });
}

export async function createGeminiPlatformPiExtension(
  pi: PiExtensionAPI,
  options: {
    configDir?: string;
    env?: NodeJS.ProcessEnv;
    autoStartServer?: boolean;
    discoverModels?: (opts: DiscoverModelsOptions) => Promise<CatalogModel[]>;
  } = {}
): Promise<void> {
  let activeServer: RunningBridgeServer | undefined;
  let sessionOverrides: Partial<BridgeConfig> = {};
  let discoveredModels: CatalogModel[] = [];
  const runDiscovery = options.discoverModels ?? discoverPlatformModels;

  const resolveActiveConfig = (): BridgeConfig =>
    loadConfig({
      configDir: options.configDir,
      env: options.env,
      overrides: sessionOverrides,
    });

  const buildCurrentCatalog = (): CatalogModel[] =>
    getMergedCatalog({
      configDir: options.configDir,
      env: options.env,
      discoveredModels,
    });

  const refreshModelsFromPlatform = async (context?: {
    signal?: AbortSignal;
  }): Promise<Array<Record<string, unknown>>> => {
    const config = resolveActiveConfig();
    if (config.projectId) {
      discoveredModels = await runDiscovery({
        config,
        signal: context?.signal,
      });
    }
    const merged = buildCurrentCatalog();
    activeServer?.setCatalog(merged);
    return toPiChatModels(merged);
  };

  const ensureProviderSynced = async (config: BridgeConfig): Promise<void> => {
    const catalog = buildCurrentCatalog();
    if (options.autoStartServer === false) {
      registerPiProvider(
        pi,
        `http://127.0.0.1:${config.port}`,
        "gpb_configure_via_serve",
        catalog,
        refreshModelsFromPlatform
      );
      return;
    }

    if (activeServer) {
      await activeServer.close().catch(() => undefined);
      activeServer = undefined;
    }

    activeServer = await startBridgeServer({
      config,
      host: "127.0.0.1",
      port: 0,
      configDir: options.configDir,
      catalog,
    });
    registerPiProvider(
      pi,
      activeServer.baseUrl,
      activeServer.bearerToken,
      catalog,
      refreshModelsFromPlatform
    );
  };

  await ensureProviderSynced(resolveActiveConfig());

  pi.on?.("session_shutdown", async () => {
    if (activeServer) {
      await activeServer.close().catch(() => undefined);
      activeServer = undefined;
    }
  });

  const applyAndPersistUpdates = async (
    updates: Partial<BridgeConfig>,
    reset: boolean,
    ctx: PiCommandContext
  ): Promise<void> => {
    const savedPath = saveConfig(updates, { configDir: options.configDir, env: options.env });
    sessionOverrides = reset ? { ...updates } : { ...sessionOverrides, ...updates };
    const updated = resolveActiveConfig();
    await ensureProviderSynced(updated);
    ctx.ui.notify(
      `Saved Gemini platform config to ${savedPath}\n${formatSetupSummary(updated)}`,
      "info"
    );
  };

  const handleGcpSetup = async (args: string, ctx: PiCommandContext): Promise<void> => {
    try {
      const parsed = parseGcpSetupArgs(args);
      if (parsed.hasAnyFlag) {
        const updates = buildConfigUpdatesFromFlags(parsed);
        const hasConfigChanges = parsed.reset || Object.keys(updates).length > 0;
        if (hasConfigChanges) {
          await applyAndPersistUpdates(updates, Boolean(parsed.reset), ctx);
        }
        if (parsed.discover) {
          const refreshed = await refreshModelsFromPlatform();
          await ensureProviderSynced(resolveActiveConfig());
          ctx.ui.notify(
            `Discovered ${discoveredModels.length} live Model garden model(s); ${refreshed.length} chat model(s) now registered under gemini-platform.`,
            "info"
          );
        }
        return;
      }

      const current = resolveActiveConfig();
      const interactiveUpdates = await promptInteractiveConfigUpdates(current, ctx.ui);
      if (!interactiveUpdates) {
        ctx.ui.notify(formatSetupSummary(current), "info");
        return;
      }
      await applyAndPersistUpdates(interactiveUpdates, false, ctx);
    } catch (err) {
      ctx.ui.notify(`Gemini platform setup error: ${formatSafeError(err)}`, "error");
    }
  };

  const commandSpec = {
    description:
      "Configure Google Cloud Gemini platform project, location (global/us/eu/regional), fail-closed auth mode, cache TTL, and tracking ID.",
    handler: handleGcpSetup,
  };

  pi.registerCommand("gcp-setup", commandSpec);
  pi.registerCommand("setup-gemini-platform", commandSpec);
}

export default async function geminiPlatformBridgeExtension(pi: PiExtensionAPI): Promise<void> {
  await createGeminiPlatformPiExtension(pi);
}
