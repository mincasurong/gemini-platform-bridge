import {
  loadUserModels,
  type ModelProtocol,
  type UserModelDefinition,
} from "../core/config.js";
import { validateModelId } from "../core/validation.js";

export interface CatalogModel {
  id: string;
  name: string;
  publisher: string;
  protocol: ModelProtocol;
  modalities: Array<"text" | "image" | "audio" | "video">;
  outputModalities: Array<"text" | "image">;
  reasoning: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  source: "public-ga" | "user-local" | "discovered" | "dynamic-passthrough";
  description: string;
}

/**
 * Strictly publicly documented, GA Gemini platform & Model garden models.
 * Never add unreleased, private, Trusted Tester, or internal codename identifiers here.
 * Users with custom or preview access configure them in ~/.gemini-platform-bridge/models.json.
 */
export const PUBLIC_MODELS: readonly CatalogModel[] = [
  {
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    publisher: "google",
    protocol: "gemini",
    modalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    reasoning: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    source: "public-ga",
    description: "GA Google Gemini reasoning & coding flagship on Gemini platform.",
  },
  {
    id: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    publisher: "google",
    protocol: "gemini",
    modalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    reasoning: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    source: "public-ga",
    description: "GA high-throughput balanced reasoning & multimodal Gemini model.",
  },
  {
    id: "gemini-2.5-flash-lite",
    name: "Gemini 2.5 Flash-Lite",
    publisher: "google",
    protocol: "gemini",
    modalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    reasoning: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    source: "public-ga",
    description: "GA cost-efficient, low-latency Gemini model for high-volume workloads.",
  },
  {
    id: "gemini-2.0-flash",
    name: "Gemini 2.0 Flash",
    publisher: "google",
    protocol: "gemini",
    modalities: ["text", "image", "audio", "video"],
    outputModalities: ["text"],
    reasoning: false,
    contextWindow: 1_048_576,
    maxOutputTokens: 8_192,
    source: "public-ga",
    description: "GA Gemini 2.0 Flash multimodal workhorse.",
  },
  {
    id: "gemini-2.5-flash-image",
    name: "Gemini 2.5 Flash Image",
    publisher: "google",
    protocol: "gemini",
    modalities: ["text", "image"],
    outputModalities: ["text", "image"],
    reasoning: false,
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    source: "public-ga",
    description: "GA native Gemini image generation and conversational image editing model.",
  },
  {
    id: "imagen-3.0-generate-002",
    name: "Imagen 3 (002)",
    publisher: "google",
    protocol: "imagen",
    modalities: ["text"],
    outputModalities: ["image"],
    reasoning: false,
    contextWindow: 4_096,
    maxOutputTokens: 0,
    source: "public-ga",
    description: "GA Imagen 3 high-fidelity text-to-image generation on Gemini platform.",
  },
  {
    id: "imagen-3.0-fast-generate-001",
    name: "Imagen 3 Fast (001)",
    publisher: "google",
    protocol: "imagen",
    modalities: ["text"],
    outputModalities: ["image"],
    reasoning: false,
    contextWindow: 4_096,
    maxOutputTokens: 0,
    source: "public-ga",
    description: "GA low-latency Imagen 3 text-to-image generation.",
  },
  {
    id: "claude-sonnet-4@20250514",
    name: "Claude Sonnet 4 (Model garden)",
    publisher: "anthropic",
    protocol: "anthropic",
    modalities: ["text", "image"],
    outputModalities: ["text"],
    reasoning: true,
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    source: "public-ga",
    description: "GA Anthropic Claude Sonnet 4 via Model garden on Gemini platform.",
  },
  {
    id: "claude-3-7-sonnet@20250219",
    name: "Claude 3.7 Sonnet (Model garden)",
    publisher: "anthropic",
    protocol: "anthropic",
    modalities: ["text", "image"],
    outputModalities: ["text"],
    reasoning: true,
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    source: "public-ga",
    description: "GA Anthropic Claude 3.7 Sonnet with hybrid reasoning on Model garden.",
  },
  {
    id: "claude-3-5-haiku@20241022",
    name: "Claude 3.5 Haiku (Model garden)",
    publisher: "anthropic",
    protocol: "anthropic",
    modalities: ["text", "image"],
    outputModalities: ["text"],
    reasoning: false,
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    source: "public-ga",
    description: "GA fast Anthropic Claude 3.5 Haiku on Model garden.",
  },
  {
    id: "meta/llama-3.3-70b-instruct-maas",
    name: "Llama 3.3 70B Instruct (MaaS)",
    publisher: "meta",
    protocol: "openai-maas",
    modalities: ["text"],
    outputModalities: ["text"],
    reasoning: false,
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    source: "public-ga",
    description: "GA Meta Llama 3.3 70B Instruct via Model as a Service on Gemini platform.",
  },
];

function userModelToCatalogModel(def: UserModelDefinition): CatalogModel {
  const isImage = def.protocol === "imagen" || def.id.includes("image");
  return {
    id: def.id,
    name: def.name,
    publisher: def.publisher,
    protocol: def.protocol,
    modalities: def.modalities && def.modalities.length > 0 ? def.modalities : ["text"],
    outputModalities: isImage
      ? def.protocol === "imagen"
        ? ["image"]
        : ["text", "image"]
      : ["text"],
    reasoning: def.reasoning ?? false,
    contextWindow: def.contextWindow ?? 128_000,
    maxOutputTokens: def.maxOutputTokens ?? 8_192,
    source: "user-local",
    description: def.description ?? "User-configured local model from ~/.gemini-platform-bridge/models.json.",
  };
}

export function mergeCatalogLayers(options: {
  publicModels?: readonly CatalogModel[];
  discoveredModels?: readonly CatalogModel[];
  userModels?: readonly UserModelDefinition[];
}): CatalogModel[] {
  const byId = new Map<string, CatalogModel>();
  // Lowest precedence: dynamically discovered Model garden entries.
  for (const model of options.discoveredModels ?? []) {
    byId.set(model.id, model);
  }
  // Curated public GA metadata enriches discovered entries with verified limits/descriptions.
  for (const model of options.publicModels ?? PUBLIC_MODELS) {
    byId.set(model.id, model);
  }
  // Highest precedence: user-local ~/.gemini-platform-bridge/models.json overrides.
  for (const userDef of options.userModels ?? []) {
    byId.set(userDef.id, userModelToCatalogModel(userDef));
  }
  return [...byId.values()];
}

export function getMergedCatalog(
  options: {
    configDir?: string;
    env?: NodeJS.ProcessEnv;
    discoveredModels?: readonly CatalogModel[];
  } = {}
): CatalogModel[] {
  const userModels = loadUserModels(options);
  return mergeCatalogLayers({
    publicModels: PUBLIC_MODELS,
    discoveredModels: options.discoveredModels,
    userModels,
  });
}

export function resolveModel(
  rawModelId: string,
  catalog: readonly CatalogModel[] = PUBLIC_MODELS
): CatalogModel {
  const modelId = validateModelId(rawModelId);
  const exact = catalog.find((m) => m.id === modelId);
  if (exact) {
    return exact;
  }

  // Dynamic pass-through for org-specific or custom model IDs without hardcoding them in the repo.
  if (modelId.startsWith("claude-")) {
    return {
      id: modelId,
      name: modelId,
      publisher: "anthropic",
      protocol: "anthropic",
      modalities: ["text", "image"],
      outputModalities: ["text"],
      reasoning: true,
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      source: "dynamic-passthrough",
      description: "Dynamic pass-through Anthropic model on Model garden.",
    };
  }

  if (modelId.startsWith("imagen-")) {
    return {
      id: modelId,
      name: modelId,
      publisher: "google",
      protocol: "imagen",
      modalities: ["text"],
      outputModalities: ["image"],
      reasoning: false,
      contextWindow: 4_096,
      maxOutputTokens: 0,
      source: "dynamic-passthrough",
      description: "Dynamic pass-through Imagen model on Gemini platform.",
    };
  }

  if (modelId.includes("/")) {
    const [publisher] = modelId.split("/");
    return {
      id: modelId,
      name: modelId,
      publisher: publisher!,
      protocol: "openai-maas",
      modalities: ["text"],
      outputModalities: ["text"],
      reasoning: false,
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      source: "dynamic-passthrough",
      description: "Dynamic pass-through Model as a Service endpoint.",
    };
  }

  return {
    id: modelId,
    name: modelId,
    publisher: "google",
    protocol: "gemini",
    modalities: ["text", "image"],
    outputModalities: ["text"],
    reasoning: true,
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    source: "dynamic-passthrough",
    description: "Dynamic pass-through Google model on Gemini platform.",
  };
}
