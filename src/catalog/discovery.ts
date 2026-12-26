import { type AuthConfig, getAuthHeaders } from "../core/auth.js";
import type { BridgeConfig, ModelProtocol } from "../core/config.js";
import { redactSecrets } from "../core/dlp.js";
import { fetchWithRetry, type RetryOptions } from "../core/retry.js";
import {
  buildPublisherModelsListUrl,
  validateModelId,
  validateProjectId,
  validatePublisher,
} from "../core/validation.js";
import { buildAttributionHeaders } from "../protocols/platform-client.js";
import { type CatalogModel, getMergedCatalog } from "./public-models.js";

export const DEFAULT_DISCOVERY_PUBLISHERS = ["google", "anthropic"] as const;

const DISCOVERABLE_PREFIXES = [
  "gemini-",
  "imagen-",
  "claude-",
  "llama-",
  "mistral-",
  "gemma-",
];

const EXCLUDED_SUBSTRINGS = ["embedding", "aqa", "gecko", "bison", "unicorn", "codechat", "text-"];

export interface RawPublisherModel {
  name?: string;
  versionId?: string;
  launchStage?: string;
  openSourceCategory?: string;
}

export interface DiscoverModelsOptions {
  config: BridgeConfig;
  publishers?: readonly string[];
  maxPagesPerPublisher?: number;
  pageSize?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  authHeadersProvider?: (config: AuthConfig) => Promise<Record<string, string>>;
  retryOptions?: RetryOptions;
}

function inferDiscoveredProtocol(publisher: string, modelId: string): ModelProtocol {
  if (publisher === "anthropic" || modelId.startsWith("claude-")) {
    return "anthropic";
  }
  if (modelId.startsWith("imagen-")) {
    return "imagen";
  }
  if (publisher !== "google") {
    return "openai-maas";
  }
  return "gemini";
}

function shouldIncludeDiscoveredModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (EXCLUDED_SUBSTRINGS.some((sub) => lower.includes(sub))) {
    return false;
  }
  return DISCOVERABLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function parsePublisherModelResource(
  raw: RawPublisherModel,
  fallbackPublisher: string
): CatalogModel | undefined {
  if (!raw.name || typeof raw.name !== "string") {
    return undefined;
  }
  const match = /^publishers\/([a-z][a-z0-9-]{1,62})\/models\/([^/?#]+)$/.exec(raw.name.trim());
  if (!match) {
    return undefined;
  }

  const publisher = validatePublisher(match[1] ?? fallbackPublisher);
  let id = match[2]!;
  if (
    publisher === "anthropic" &&
    raw.versionId &&
    raw.versionId !== "default" &&
    !id.includes("@")
  ) {
    id = `${id}@${raw.versionId}`;
  }

  if (!shouldIncludeDiscoveredModel(id)) {
    return undefined;
  }

  try {
    id = validateModelId(id);
  } catch {
    return undefined;
  }

  const protocol = inferDiscoveredProtocol(publisher, id);
  const isImagen = protocol === "imagen";
  const isImageCapable = isImagen || id.toLowerCase().includes("image");
  const isAnthropic = protocol === "anthropic";
  const stage = typeof raw.launchStage === "string" && raw.launchStage ? ` (${raw.launchStage})` : "";

  return {
    id,
    name: `${id}${stage}`,
    publisher,
    protocol,
    modalities: isImagen ? ["text"] : ["text", "image"],
    outputModalities: isImagen ? ["image"] : isImageCapable ? ["text", "image"] : ["text"],
    reasoning: !isImagen,
    contextWindow: isAnthropic ? 200_000 : isImagen ? 4_096 : 1_048_576,
    maxOutputTokens: isImagen ? 0 : isAnthropic ? 64_000 : 65_536,
    source: "discovered",
    description: `Live discovered Model garden model from publishers/${publisher}${stage}.`,
  };
}

/**
 * Discovers live Model garden publisher models accessible to the user's authenticated GCP project
 * via the official Gemini platform API (`v1beta1/publishers/{publisher}/models`).
 */
export async function discoverPlatformModels(
  options: DiscoverModelsOptions
): Promise<CatalogModel[]> {
  const { config } = options;
  if (!config.projectId) {
    throw new Error(
      "Missing GCP projectId for live model discovery. Set GOOGLE_CLOUD_PROJECT or pass --project."
    );
  }
  const projectId = validateProjectId(config.projectId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const authHeadersProvider = options.authHeadersProvider ?? getAuthHeaders;
  const publishers = (options.publishers ?? DEFAULT_DISCOVERY_PUBLISHERS).map(validatePublisher);
  const maxPages = Math.min(10, Math.max(1, options.maxPagesPerPublisher ?? 3));
  const pageSize = options.pageSize ?? 100;

  const authHeaders = await authHeadersProvider({
    authMode: config.authMode,
    impersonateServiceAccount: config.impersonateServiceAccount,
    saKeyPath: config.saKeyPath,
    projectId,
  });
  const attributionHeaders = buildAttributionHeaders(config.trackingId);
  const headers: Record<string, string> = {
    ...attributionHeaders,
    ...authHeaders,
  };

  const discovered: CatalogModel[] = [];
  const seenIds = new Set<string>();

  for (const publisher of publishers) {
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const url = buildPublisherModelsListUrl({
        location: config.location,
        publisher,
        pageSize,
        pageToken,
      });

      const response = await fetchWithRetry(
        () =>
          fetchImpl(url, {
            method: "GET",
            headers,
            signal: options.signal,
          }),
        {
          ...options.retryOptions,
          signal: options.signal,
        }
      );

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `Model garden discovery failed for publisher "${publisher}" (HTTP ${response.status}): ${redactSecrets(errText)}`
        );
      }

      const payload = (await response.json()) as {
        publisherModels?: RawPublisherModel[];
        nextPageToken?: string;
      };
      for (const rawModel of payload.publisherModels ?? []) {
        const parsed = parsePublisherModelResource(rawModel, publisher);
        if (parsed && !seenIds.has(parsed.id)) {
          seenIds.add(parsed.id);
          discovered.push(parsed);
        }
      }

      if (!payload.nextPageToken) {
        break;
      }
      pageToken = payload.nextPageToken;
    }
  }

  return discovered;
}

export async function getDiscoveredMergedCatalog(
  options: DiscoverModelsOptions & { configDir?: string; env?: NodeJS.ProcessEnv }
): Promise<CatalogModel[]> {
  const discoveredModels = await discoverPlatformModels(options);
  return getMergedCatalog({
    configDir: options.configDir,
    env: options.env,
    discoveredModels,
  });
}
