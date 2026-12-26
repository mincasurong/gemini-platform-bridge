export type AuthMode = "adc" | "impersonate" | "sa-key";
export type PromptCacheTtl = "5m" | "1h" | "off";

const PROJECT_ID_RE = /^[a-z][a-z0-9.:-]{4,61}[a-z0-9]$/i;
const LOCATION_RE = /^(global|us|eu|asia|[a-z]+-[a-z]+\d+)$/;
const PUBLISHER_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SIMPLE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;
const TRACKING_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SA_EMAIL_RE = /^[a-zA-Z0-9._-]{1,64}@[a-zA-Z0-9.-]+\.gserviceaccount\.com$/;
const REGIONAL_HOST_RE = /^[a-z0-9-]+-aiplatform\.googleapis\.com$/;

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function validateProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!PROJECT_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new ValidationError(
      `Invalid GCP projectId "${trimmed}". Expected 6-63 characters matching /^[a-z][a-z0-9.:-]{4,61}[a-z0-9]$/i.`
    );
  }
  return trimmed;
}

export function validateLocation(location: string): string {
  const trimmed = location.trim();
  if (!LOCATION_RE.test(trimmed)) {
    throw new ValidationError(
      `Invalid GCP location "${trimmed}". Expected "global", "us", "eu", "asia", or a regional endpoint such as "us-central1" or "europe-west4".`
    );
  }
  return trimmed;
}

export function validatePublisher(publisher: string): string {
  const trimmed = publisher.trim();
  if (!PUBLISHER_RE.test(trimmed)) {
    throw new ValidationError(
      `Invalid Model garden publisher "${trimmed}". Expected lowercase letters, digits, and hyphens.`
    );
  }
  return trimmed;
}

export function validateModelId(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\") || trimmed.includes("?") || trimmed.includes("#")) {
    throw new ValidationError(`Invalid modelId "${trimmed}".`);
  }

  const slashParts = trimmed.split("/");
  if (slashParts.length === 1) {
    if (!SIMPLE_MODEL_ID_RE.test(trimmed)) {
      throw new ValidationError(`Invalid modelId "${trimmed}".`);
    }
    return trimmed;
  }

  if (slashParts.length === 2) {
    const [pub, mod] = slashParts;
    if (!pub || !mod || !PUBLISHER_RE.test(pub) || !SIMPLE_MODEL_ID_RE.test(mod)) {
      throw new ValidationError(`Invalid publisher/model identifier "${trimmed}".`);
    }
    return `${pub}/${mod}`;
  }

  throw new ValidationError(
    `Invalid modelId "${trimmed}". Expected "<model>" or "<publisher>/<model>".`
  );
}

export function validateTrackingId(trackingId: string): string {
  const trimmed = trackingId.trim();
  if (!TRACKING_ID_RE.test(trimmed)) {
    throw new ValidationError(
      `Invalid trackingId "${trimmed}". Expected 1-64 characters matching /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.`
    );
  }
  return trimmed;
}

export function validateServiceAccountEmail(email: string): string {
  const trimmed = email.trim();
  if (!SA_EMAIL_RE.test(trimmed) || trimmed.includes("..")) {
    throw new ValidationError(
      `Invalid GCP service account email "${trimmed}". Expected a *.gserviceaccount.com principal.`
    );
  }
  return trimmed;
}

export function validateAuthMode(mode: string): AuthMode {
  if (mode === "adc" || mode === "impersonate" || mode === "sa-key") {
    return mode;
  }
  throw new ValidationError(
    `Invalid authMode "${mode}". Expected one of: "adc", "impersonate", "sa-key".`
  );
}

export function validatePromptCacheTtl(ttl: string): PromptCacheTtl {
  if (ttl === "5m" || ttl === "1h" || ttl === "off") {
    return ttl;
  }
  throw new ValidationError(
    `Invalid promptCacheTtl "${ttl}". Expected one of: "5m", "1h", "off".`
  );
}

export function assertLoopbackHost(host: string): "127.0.0.1" {
  const trimmed = host.trim();
  if (trimmed !== "127.0.0.1") {
    throw new ValidationError(
      `Refusing to bind local router to non-loopback host "${trimmed}". Only "127.0.0.1" is allowed.`
    );
  }
  return "127.0.0.1";
}

export function getPlatformHost(location: string): string {
  const validLocation = validateLocation(location);
  if (validLocation === "global") {
    return "aiplatform.googleapis.com";
  }
  return `${validLocation}-aiplatform.googleapis.com`;
}

export function validatePlatformUrl(urlString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new ValidationError(`Malformed Gemini platform URL: "${urlString}".`);
  }

  if (parsed.protocol !== "https:") {
    throw new ValidationError(
      `Disallowed protocol "${parsed.protocol}". Gemini platform requests must use https:.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError("Disallowed userinfo credentials in Gemini platform URL.");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new ValidationError(`Disallowed port "${parsed.port}" in Gemini platform URL.`);
  }

  const host = parsed.hostname.toLowerCase();
  const isGlobalHost = host === "aiplatform.googleapis.com";
  const isRegionalHost = REGIONAL_HOST_RE.test(host) && host !== "global-aiplatform.googleapis.com";
  if (!isGlobalHost && !isRegionalHost) {
    throw new ValidationError(
      `Disallowed hostname "${parsed.hostname}". Only aiplatform.googleapis.com and <region>-aiplatform.googleapis.com are permitted.`
    );
  }

  if (parsed.pathname.includes("..") || parsed.pathname.includes("//")) {
    throw new ValidationError("Disallowed path traversal sequence in Gemini platform URL.");
  }

  return parsed;
}

export interface PublisherModelUrlParams {
  projectId: string;
  location: string;
  publisher: string;
  modelId: string;
  action: "generateContent" | "streamGenerateContent" | "rawPredict" | "streamRawPredict" | "predict";
  apiVersion?: "v1" | "v1beta1";
  query?: Record<string, string>;
}

export function buildPublisherModelUrl(params: PublisherModelUrlParams): string {
  const projectId = validateProjectId(params.projectId);
  const location = validateLocation(params.location);
  const publisher = validatePublisher(params.publisher);
  const validatedModel = validateModelId(params.modelId);
  const modelSegment = validatedModel.includes("/")
    ? validatedModel.split("/")[1]!
    : validatedModel;
  const apiVersion = params.apiVersion ?? "v1";
  const host = getPlatformHost(location);

  const url = new URL(
    `https://${host}/${apiVersion}/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/${encodeURIComponent(publisher)}/models/${encodeURIComponent(modelSegment)}:${params.action}`
  );
  if (params.query) {
    for (const [k, v] of Object.entries(params.query)) {
      url.searchParams.set(k, v);
    }
  }
  return validatePlatformUrl(url.toString()).toString();
}

export function buildOpenAiMaasUrl(params: {
  projectId: string;
  location: string;
  path: "chat/completions";
}): string {
  const projectId = validateProjectId(params.projectId);
  const location = validateLocation(params.location);
  const host = getPlatformHost(location);
  const raw = `https://${host}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/endpoints/openapi/${params.path}`;
  return validatePlatformUrl(raw).toString();
}

export function buildPublisherModelResourceName(params: {
  projectId: string;
  location: string;
  publisher: string;
  modelId: string;
}): string {
  const projectId = validateProjectId(params.projectId);
  const location = validateLocation(params.location);
  const publisher = validatePublisher(params.publisher);
  const validatedModel = validateModelId(params.modelId);
  const modelSegment = validatedModel.includes("/")
    ? validatedModel.split("/")[1]!
    : validatedModel;
  return `projects/${projectId}/locations/${location}/publishers/${publisher}/models/${modelSegment}`;
}

export function buildCachedContentsUrl(params: {
  projectId: string;
  location: string;
  apiVersion?: "v1" | "v1beta1";
}): string {
  const projectId = validateProjectId(params.projectId);
  const location = validateLocation(params.location);
  const apiVersion = params.apiVersion ?? "v1";
  const host = getPlatformHost(location);
  const raw = `https://${host}/${apiVersion}/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/cachedContents`;
  return validatePlatformUrl(raw).toString();
}

export function buildPublisherModelsListUrl(params: {
  location: string;
  publisher: string;
  pageSize?: number;
  pageToken?: string;
}): string {
  const location = validateLocation(params.location);
  const publisher = validatePublisher(params.publisher);
  const host = getPlatformHost(location);
  const url = new URL(
    `https://${host}/v1beta1/publishers/${encodeURIComponent(publisher)}/models`
  );
  if (params.pageSize !== undefined) {
    const bounded = Math.min(200, Math.max(1, Math.floor(params.pageSize)));
    url.searchParams.set("pageSize", String(bounded));
  }
  if (params.pageToken) {
    url.searchParams.set("pageToken", params.pageToken);
  }
  return validatePlatformUrl(url.toString()).toString();
}
