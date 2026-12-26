#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { getDiscoveredMergedCatalog } from "./catalog/discovery.js";
import { getMergedCatalog } from "./catalog/public-models.js";
import { discoverExistingAdcFile, resolveAuthClient } from "./core/auth.js";
import { type BridgeConfig, getConfigFilePath, loadConfig } from "./core/config.js";
import { formatSafeError } from "./core/dlp.js";
import { createLogger, type LogLevel, parseLogLevel } from "./core/logger.js";
import {
  assertLoopbackHost,
  getPlatformHost,
  validateAuthMode,
  validateLocation,
  validateModelId,
  validateProjectId,
  validatePromptCacheTtl,
  validateServiceAccountEmail,
  validateTrackingId,
} from "./core/validation.js";
import {
  generateHarnessSetup,
  isSupportedHarness,
  SUPPORTED_HARNESSES,
} from "./harnesses/config-generators.js";
import { DEFAULT_MIN_CACHE_TOKENS } from "./protocols/context-cache.js";
import { PACKAGE_VERSION } from "./protocols/platform-client.js";
import { startBridgeServer } from "./server/router.js";

interface CliFlags {
  projectId?: string;
  location?: string;
  authMode?: BridgeConfig["authMode"];
  impersonateServiceAccount?: string;
  saKeyPath?: string;
  promptCacheTtl?: BridgeConfig["promptCacheTtl"];
  geminiContextCache?: boolean;
  minCacheTokens?: number;
  fallbackModels?: string[];
  trackingId?: string;
  port?: number;
  host?: string;
  saName?: string;
  logLevel?: LogLevel;
  discover?: boolean;
  publishers?: string[];
  json?: boolean;
  help?: boolean;
  version?: boolean;
}

export function parseCliArgs(argv: string[]): { command: string; positionals: string[]; flags: CliFlags } {
  const positionals: string[] = [];
  const flags: CliFlags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const takeValue = (): string => {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error(`Option ${arg} requires a value.`);
      }
      i += 1;
      return val;
    };

    switch (arg) {
      case "-h":
      case "--help":
        flags.help = true;
        break;
      case "-v":
      case "--version":
        flags.version = true;
        break;
      case "--json":
        flags.json = true;
        break;
      case "--project":
        flags.projectId = validateProjectId(takeValue());
        break;
      case "--location":
        flags.location = validateLocation(takeValue());
        break;
      case "--auth":
        flags.authMode = validateAuthMode(takeValue());
        break;
      case "--impersonate-sa":
        flags.impersonateServiceAccount = validateServiceAccountEmail(takeValue());
        break;
      case "--sa-key":
        flags.saKeyPath = takeValue();
        break;
      case "--cache-ttl":
        flags.promptCacheTtl = validatePromptCacheTtl(takeValue());
        break;
      case "--gemini-cache": {
        const val = takeValue().trim().toLowerCase();
        if (val === "on" || val === "true" || val === "1") {
          flags.geminiContextCache = true;
        } else if (val === "off" || val === "false" || val === "0") {
          flags.geminiContextCache = false;
        } else {
          throw new Error('--gemini-cache expects "on" or "off".');
        }
        break;
      }
      case "--min-cache-tokens": {
        const num = Number(takeValue());
        if (!Number.isInteger(num) || num < 256) {
          throw new Error("--min-cache-tokens must be an integer >= 256.");
        }
        flags.minCacheTokens = num;
        break;
      }
      case "--fallback-models": {
        const raw = takeValue();
        flags.fallbackModels =
          raw === "none" || raw === "off"
            ? []
            : raw
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
                .map((s) => validateModelId(s));
        break;
      }
      case "--tracking-id":
        flags.trackingId = validateTrackingId(takeValue());
        break;
      case "--port": {
        const portNum = Number(takeValue());
        if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
          throw new Error("--port must be an integer between 0 and 65535.");
        }
        flags.port = portNum;
        break;
      }
      case "--host":
        flags.host = assertLoopbackHost(takeValue());
        break;
      case "--sa-name":
        flags.saName = takeValue();
        break;
      case "--log-level":
        flags.logLevel = parseLogLevel(takeValue());
        break;
      case "--discover":
      case "--discover-models":
        flags.discover = true;
        break;
      case "--publishers":
        flags.publishers = takeValue()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        positionals.push(arg);
        break;
    }
  }

  const command = positionals.shift() ?? "help";
  return { command, positionals, flags };
}

function buildConfigFromFlags(flags: CliFlags): BridgeConfig {
  return loadConfig({
    overrides: {
      ...(flags.projectId !== undefined ? { projectId: flags.projectId } : {}),
      ...(flags.location !== undefined ? { location: flags.location } : {}),
      ...(flags.authMode !== undefined ? { authMode: flags.authMode } : {}),
      ...(flags.impersonateServiceAccount !== undefined
        ? { impersonateServiceAccount: flags.impersonateServiceAccount }
        : {}),
      ...(flags.saKeyPath !== undefined ? { saKeyPath: flags.saKeyPath } : {}),
      ...(flags.promptCacheTtl !== undefined ? { promptCacheTtl: flags.promptCacheTtl } : {}),
      ...(flags.geminiContextCache !== undefined
        ? { geminiContextCache: flags.geminiContextCache }
        : {}),
      ...(flags.minCacheTokens !== undefined ? { minCacheTokens: flags.minCacheTokens } : {}),
      ...(flags.fallbackModels !== undefined ? { fallbackModels: flags.fallbackModels } : {}),
      ...(flags.trackingId !== undefined ? { trackingId: flags.trackingId } : {}),
      ...(flags.port !== undefined ? { port: flags.port } : {}),
    },
  });
}

function printHelp(): void {
  console.log(`gemini-platform-bridge (gpb) v${PACKAGE_VERSION}
Universal, security-hardened Google Cloud Gemini platform router & plugin suite.

Usage:
  gpb <command> [options]

Commands:
  serve                   Start hardened 127.0.0.1 loopback router (OpenAI + Anthropic + Gemini APIs)
  setup <harness>         Print setup config for: ${SUPPORTED_HARNESSES.join(", ")}
  doctor                  Verify GCP project, endpoint host, and fail-closed auth token acquisition
  init-sa                 Print least-privilege gcloud commands for Service Account Impersonation
  models                  List merged public GA + user-local (~/.gemini-platform-bridge/models.json) catalog

Global Options:
  --project <id>          GCP Project ID (or GOOGLE_CLOUD_PROJECT)
  --location <loc>        global | us | eu | asia | regional (e.g. us-central1, europe-west4)
  --auth <mode>           Fail-closed auth mode: adc | impersonate | sa-key
  --impersonate-sa <sa>   Target Service Account email for --auth impersonate
  --sa-key <path>         Path to Service Account JSON key for --auth sa-key
  --cache-ttl <ttl>       Prompt & context cache TTL: 5m | 1h | off
  --gemini-cache <on|off> Explicit Gemini cachedContents prefix caching (>=2,048 tokens)
  --min-cache-tokens <n>  Minimum prefix token threshold for cachedContents (default: 2048)
  --fallback-models <ids> Comma-separated fallback model pool on transient 429/503
  --tracking-id <id>      Optional Usage Attribution Tracking ID
  --port <num>            Loopback port for serve (default: 8787)
  --discover              Query live Model garden publisher models from your GCP project
  --discover-models       Pre-populate /v1/models with live discovered Model garden models on serve
  --publishers <list>     Comma-separated publishers for discovery (default: google,anthropic)
  --log-level <lvl>       Structured stderr logs: silent | error | info | debug (default: error)
  --json                  Output structured JSON where supported
  -v, --version           Show version
  -h, --help              Show this help
`);
}

export function buildInitSaInstructions(projectId: string, saName = "gemini-platform-runner"): string {
  const validProject = validateProjectId(projectId);
  const cleanSa = saName.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  const saEmail = `${cleanSa}@${validProject}.iam.gserviceaccount.com`;

  return `# Least-Privilege Service Account Impersonation for Google Cloud Gemini platform
# Zero static JSON private keys stored on disk!

# 1. Enable the Gemini platform API (aiplatform.googleapis.com) and IAM Credentials API
gcloud services enable aiplatform.googleapis.com iamcredentials.googleapis.com \\
  --project="${validProject}"

# 2. Create a dedicated runtime Service Account
gcloud iam service-accounts create "${cleanSa}" \\
  --display-name="Gemini platform bridge runtime SA" \\
  --project="${validProject}"

# 3. Grant ONLY roles/aiplatform.user to the runtime Service Account
gcloud projects add-iam-policy-binding "${validProject}" \\
  --member="serviceAccount:${saEmail}" \\
  --role="roles/aiplatform.user"

# 4. Allow your human developer account to impersonate the runtime SA
USER_EMAIL="$(gcloud config get-value account)"
gcloud iam service-accounts add-iam-policy-binding "${saEmail}" \\
  --member="user:\${USER_EMAIL}" \\
  --role="roles/iam.serviceAccountTokenCreator" \\
  --project="${validProject}"

# 5. Refresh ADC and start gpb in fail-closed impersonate mode
gcloud auth application-default login
gpb doctor --project "${validProject}" --auth impersonate --impersonate-sa "${saEmail}"
gpb serve  --project "${validProject}" --auth impersonate --impersonate-sa "${saEmail}"
`;
}

async function runServe(flags: CliFlags): Promise<void> {
  const host = assertLoopbackHost(flags.host ?? "127.0.0.1");
  const config = buildConfigFromFlags(flags);
  if (!config.projectId) {
    throw new Error(
      "Missing GCP project ID. Provide --project <your-gcp-project-id> or set GOOGLE_CLOUD_PROJECT."
    );
  }

  // Fail-closed startup check: verify auth config before accepting requests.
  const authClient = await resolveAuthClient({
    authMode: config.authMode,
    impersonateServiceAccount: config.impersonateServiceAccount,
    saKeyPath: config.saKeyPath,
    projectId: config.projectId,
  });

  const logger = createLogger({ level: flags.logLevel });
  const catalog = flags.discover
    ? await getDiscoveredMergedCatalog({
        config,
        publishers: flags.publishers,
      })
    : getMergedCatalog();

  const running = await startBridgeServer({
    config,
    host,
    port: config.port,
    catalog,
    logger,
    platformClientOptions: {
      retryOptions: {
        onRetry: (info) =>
          logger.info("upstream.retry", {
            attempt: info.attempt,
            delayMs: info.delayMs,
            status: info.status,
            reason: info.reason,
          }),
      },
    },
  });

  if (flags.json) {
    console.log(
      JSON.stringify({
        status: "listening",
        host: running.host,
        port: running.port,
        baseUrl: running.baseUrl,
        bearerToken: running.bearerToken,
        projectId: config.projectId,
        location: config.location,
        platformHost: getPlatformHost(config.location),
        authMode: config.authMode,
        authSource: authClient.sourceDescription,
        promptCacheTtl: config.promptCacheTtl,
        geminiContextCache:
          config.promptCacheTtl !== "off" && config.geminiContextCache !== false,
        minCacheTokens: config.minCacheTokens ?? DEFAULT_MIN_CACHE_TOKENS,
        fallbackModels: config.fallbackModels ?? [],
        trackingId: config.trackingId ?? null,
      })
    );
  } else {
    const geminiCacheActive =
      config.promptCacheTtl !== "off" && config.geminiContextCache !== false;
    console.log(`gemini-platform-bridge v${PACKAGE_VERSION} listening on ${running.baseUrl}`);
    console.log(`  Gemini platform host: https://${getPlatformHost(config.location)}`);
    console.log(`  Project / Location:   ${config.projectId} / ${config.location}`);
    console.log(`  Auth mode:            ${config.authMode} (${authClient.sourceDescription})`);
    console.log(
      `  Cache TTL / Gemini:   ${config.promptCacheTtl} (cachedContents: ${geminiCacheActive ? `enabled >=${config.minCacheTokens ?? DEFAULT_MIN_CACHE_TOKENS} tok` : "off"})`
    );
    if (config.fallbackModels && config.fallbackModels.length > 0) {
      console.log(`  Fallback pool (429):  ${config.fallbackModels.join(" -> ")}`);
    }
    if (config.trackingId) {
      console.log(`  Tracking ID:          ${config.trackingId}`);
    }
    console.log("");
    console.log("Ephemeral session bearer token (timing-safe verified, loopback-only):");
    console.log(`  ${running.bearerToken}`);
    console.log("");
    console.log("Quick environment exports:");
    console.log(`  export OPENAI_BASE_URL="${running.baseUrl}/v1"`);
    console.log(`  export OPENAI_API_KEY="${running.bearerToken}"`);
    console.log(`  export ANTHROPIC_BASE_URL="${running.baseUrl}"`);
    console.log(`  export ANTHROPIC_AUTH_TOKEN="${running.bearerToken}"`);
    console.log(`  export GEMINI_API_BASE_URL="${running.baseUrl}"`);
    console.log(`  export GEMINI_API_KEY="${running.bearerToken}"`);
  }

  const shutdown = async () => {
    await running.close().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function runDoctor(flags: CliFlags): Promise<void> {
  const config = buildConfigFromFlags(flags);
  const host = getPlatformHost(config.location);
  const adcPath = discoverExistingAdcFile();

  let authStatus = "ok";
  let authSource = "";
  let tokenObtained = false;
  let errorDetail: string | undefined;

  try {
    const client = await resolveAuthClient({
      authMode: config.authMode,
      impersonateServiceAccount: config.impersonateServiceAccount,
      saKeyPath: config.saKeyPath,
      projectId: config.projectId,
    });
    authSource = client.sourceDescription;
    const token = await client.getAccessToken();
    tokenObtained = Boolean(token);
  } catch (err) {
    authStatus = "failed";
    errorDetail = formatSafeError(err);
  }

  const geminiCacheEnabled =
    config.promptCacheTtl !== "off" && config.geminiContextCache !== false;
  const minCacheTokens = config.minCacheTokens ?? DEFAULT_MIN_CACHE_TOKENS;

  const report = {
    version: PACKAGE_VERSION,
    configFile: getConfigFilePath(),
    projectId: config.projectId ?? null,
    location: config.location,
    platformHost: host,
    authMode: config.authMode,
    authStatus,
    authSource: authSource || null,
    tokenObtained,
    adcFileDetected: adcPath ?? null,
    promptCacheTtl: config.promptCacheTtl,
    contextCache: {
      enabled: geminiCacheEnabled,
      minCacheTokens,
      discountRatio: 0.9,
      endpoint: config.projectId
        ? `https://${host}/v1/projects/${config.projectId}/locations/${config.location}/cachedContents`
        : null,
    },
    circuitBreaker: {
      failureThreshold: config.circuitBreakerThreshold ?? 2,
      cooldownMs: config.circuitBreakerCooldownMs ?? 30_000,
      fallbackModels: config.fallbackModels ?? [],
    },
    usageEndpoint: `http://127.0.0.1:${config.port}/v1/usage`,
    trackingId: config.trackingId ?? null,
    ...(errorDetail ? { error: errorDetail } : {}),
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`gemini-platform-bridge doctor (v${PACKAGE_VERSION})`);
    console.log(`  Config file:      ${report.configFile}`);
    console.log(`  Project ID:       ${report.projectId ?? "(NOT SET — pass --project or set GOOGLE_CLOUD_PROJECT)"}`);
    console.log(`  Location / Host:  ${report.location} -> https://${report.platformHost}`);
    console.log(`  Auth Mode:        ${report.authMode} (fail-closed)`);
    console.log(`  Auth Status:      ${report.authStatus.toUpperCase()}${authSource ? ` (${authSource})` : ""}`);
    console.log(`  OAuth Token:      ${tokenObtained ? "acquired successfully" : "NOT acquired"}`);
    console.log(`  Prompt Cache TTL: ${report.promptCacheTtl}`);
    console.log(
      `  Context Caching:  ${geminiCacheEnabled ? `ENABLED (cachedContents >= ${minCacheTokens} tokens, up to 90% input savings)` : "DISABLED"}`
    );
    console.log(
      `  Circuit Breaker:  threshold=${report.circuitBreaker.failureThreshold}, cooldown=${report.circuitBreaker.cooldownMs}ms, fallbacks=${report.circuitBreaker.fallbackModels.length > 0 ? report.circuitBreaker.fallbackModels.join(",") : "(none)"}`
    );
    console.log(`  Telemetry Route:  GET ${report.usageEndpoint}`);
    console.log(`  Tracking ID:      ${report.trackingId ?? "(none)"}`);
    if (errorDetail) {
      console.error(`  Error:            ${errorDetail}`);
    }
  }

  if (!config.projectId || authStatus !== "ok") {
    process.exitCode = 1;
  }
}

function runSetup(positionals: string[], flags: CliFlags): void {
  const target = positionals[0];
  if (!target || !isSupportedHarness(target)) {
    throw new Error(
      `Specify a supported harness: ${SUPPORTED_HARNESSES.join(", ")}. Example: gpb setup pi`
    );
  }
  const config = buildConfigFromFlags(flags);
  const plan = generateHarnessSetup(target, config);

  if (flags.json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`# ${plan.title}`);
  console.log(`${plan.summary}`);
  console.log(`Config location: ${plan.configPathHint}\n`);
  console.log(plan.snippet);
  if (plan.envSnippet) {
    console.log("\n# Environment variables (replace <GPB_SESSION_TOKEN> with token from `gpb serve`):");
    console.log(plan.envSnippet);
  }
}

async function runModels(flags: CliFlags): Promise<void> {
  const config = buildConfigFromFlags(flags);
  const catalog = flags.discover
    ? await getDiscoveredMergedCatalog({
        config,
        publishers: flags.publishers,
      })
    : getMergedCatalog();
  if (flags.json) {
    console.log(JSON.stringify({ discovered: Boolean(flags.discover), models: catalog }, null, 2));
    return;
  }
  console.log(
    flags.discover
      ? "Gemini platform live-discovered + merged model catalog:\n"
      : "Gemini platform merged model catalog (public GA + ~/.gemini-platform-bridge/models.json):\n"
  );
  for (const m of catalog) {
    console.log(
      `  ${m.id.padEnd(40)} ${m.publisher.padEnd(10)} ${m.protocol.padEnd(12)} [${m.source}]`
    );
  }
}

export async function runCli(argv: string[]): Promise<void> {
  const { command, positionals, flags } = parseCliArgs(argv);

  if (flags.version) {
    console.log(PACKAGE_VERSION);
    return;
  }
  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  switch (command) {
    case "serve":
      await runServe(flags);
      break;
    case "doctor":
      await runDoctor(flags);
      break;
    case "setup":
      runSetup(positionals, flags);
      break;
    case "init-sa": {
      const config = buildConfigFromFlags(flags);
      const project = config.projectId ?? "your-gcp-project-id";
      console.log(buildInitSaInstructions(project, flags.saName));
      break;
    }
    case "models":
      await runModels(flags);
      break;
    default:
      throw new Error(`Unknown command "${command}". Run \`gpb --help\` for usage.`);
  }
}

function isDirectCliInvocation(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const entryPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryPath.toLowerCase() === selfPath.toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`Error: ${formatSafeError(err)}`);
    process.exit(1);
  });
}
