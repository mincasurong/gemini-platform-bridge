import { type AuthConfig, getAuthHeaders } from "../core/auth.js";
import type { BridgeConfig } from "../core/config.js";
import { redactSecrets } from "../core/dlp.js";
import { fetchWithRetry, type RetryOptions } from "../core/retry.js";
import {
  type RsiModuleName,
  UsageTelemetryTracker,
} from "../core/telemetry.js";
import {
  buildOpenAiMaasUrl,
  buildPublisherModelUrl,
  validatePlatformUrl,
  validateProjectId,
  validateTrackingId,
} from "../core/validation.js";
import {
  type CatalogModel,
  PUBLIC_MODELS,
  resolveModel,
} from "../catalog/public-models.js";
import {
  DEFAULT_MIN_CACHE_TOKENS,
  GeminiContextCacheManager,
} from "./context-cache.js";

export const PACKAGE_VERSION = "0.2.0";

export class UpstreamApiError extends Error {
  readonly status: number;
  readonly upstreamBody: string;

  constructor(status: number, upstreamBody: string) {
    const safeBody = redactSecrets(upstreamBody);
    super(`Gemini platform API error (HTTP ${status}): ${safeBody}`);
    this.name = "UpstreamApiError";
    this.status = status;
    this.upstreamBody = safeBody;
  }
}

export interface PlatformClientOptions {
  config: BridgeConfig;
  fetchImpl?: typeof fetch;
  authHeadersProvider?: (config: AuthConfig) => Promise<Record<string, string>>;
  retryOptions?: RetryOptions;
  packageVersion?: string;
  telemetry?: UsageTelemetryTracker;
  contextCache?: GeminiContextCacheManager;
  catalog?: readonly CatalogModel[];
}

export function buildAttributionHeaders(
  trackingId?: string,
  version: string = PACKAGE_VERSION
): Record<string, string> {
  const clientParts = [`gemini-platform-bridge/${version}`];
  if (trackingId) {
    const validId = validateTrackingId(trackingId);
    clientParts.push(`gpb-track/${validId}`);
  }
  return {
    "x-goog-api-client": clientParts.join(" "),
  };
}

export function detectRsiModulesForTurn(
  body: Record<string, unknown>,
  usedContextCache: boolean
): RsiModuleName[] {
  const active: RsiModuleName[] = ["Prompt"];
  const genCfg = body.generationConfig as Record<string, unknown> | undefined;
  if (genCfg?.thinkingConfig || body.thinking) {
    active.push("Plan");
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    active.push("Tool");
  }
  if (usedContextCache || typeof body.cachedContent === "string") {
    active.push("Memory");
  }
  if (Array.isArray(body.contents) && body.contents.length > 4) {
    active.push("Compact");
  }
  return active;
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const normalized = buffer.replace(/\r\n/g, "\n");
      const frames = normalized.split("\n\n");
      buffer = frames.pop() ?? "";

      for (const frame of frames) {
        if (!frame.trim()) {
          continue;
        }
        let eventName: string | undefined;
        const dataLines: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith(":")) {
            continue;
          }
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          yield { event: eventName, data: dataLines.join("\n") };
        }
      }
    }

    const tail = buffer.replace(/\r\n/g, "\n").trim();
    if (tail) {
      let eventName: string | undefined;
      const dataLines: string[] = [];
      for (const line of tail.split("\n")) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        yield { event: eventName, data: dataLines.join("\n") };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class PlatformClient {
  readonly config: BridgeConfig;
  readonly telemetry: UsageTelemetryTracker;
  readonly contextCache: GeminiContextCacheManager;
  private readonly fetchImpl: typeof fetch;
  private readonly authHeadersProvider: (config: AuthConfig) => Promise<Record<string, string>>;
  private readonly retryOptions: RetryOptions;
  private readonly packageVersion: string;
  private readonly catalog: readonly CatalogModel[];

  constructor(options: PlatformClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authHeadersProvider = options.authHeadersProvider ?? getAuthHeaders;
    this.retryOptions = options.retryOptions ?? {};
    this.packageVersion = options.packageVersion ?? PACKAGE_VERSION;
    this.catalog = options.catalog ?? PUBLIC_MODELS;
    this.contextCache = options.contextCache ?? new GeminiContextCacheManager();
    this.telemetry =
      options.telemetry ??
      new UsageTelemetryTracker({
        failureThreshold: options.config.circuitBreakerThreshold ?? 2,
        cooldownMs: options.config.circuitBreakerCooldownMs ?? 30_000,
        fallbackPool: options.config.fallbackModels ?? [],
        contextCacheEnabled:
          options.config.promptCacheTtl !== "off" &&
          options.config.geminiContextCache !== false,
        minCacheTokens: options.config.minCacheTokens ?? DEFAULT_MIN_CACHE_TOKENS,
      });
  }

  private requireProjectId(): string {
    if (!this.config.projectId) {
      throw new Error(
        "Missing GCP projectId. Set GOOGLE_CLOUD_PROJECT, pass --project, or run `gpb setup` / `/gcp-setup`."
      );
    }
    return validateProjectId(this.config.projectId);
  }

  private async request(
    url: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    const validatedUrl = validatePlatformUrl(url).toString();
    const authHeaders = await this.authHeadersProvider({
      authMode: this.config.authMode,
      impersonateServiceAccount: this.config.impersonateServiceAccount,
      saKeyPath: this.config.saKeyPath,
      projectId: this.config.projectId,
    });
    const attributionHeaders = buildAttributionHeaders(
      this.config.trackingId,
      this.packageVersion
    );

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...attributionHeaders,
      ...authHeaders,
    };

    const payload = JSON.stringify(body);
    const response = await fetchWithRetry(
      () =>
        this.fetchImpl(validatedUrl, {
          method: "POST",
          headers,
          body: payload,
          signal,
        }),
      {
        ...this.retryOptions,
        signal,
      }
    );

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new UpstreamApiError(response.status, text);
    }

    return response;
  }

  private resolveCandidateModels(primary: CatalogModel): CatalogModel[] {
    if (primary.protocol !== "gemini") {
      return [primary];
    }
    const candidateIds = this.telemetry.resolveCandidatePool(primary.id);
    return candidateIds
      .map((id) => (id === primary.id ? primary : resolveModel(id, this.catalog)))
      .filter((m) => m.protocol === "gemini");
  }

  private recordGeminiResponseUsage(
    modelId: string,
    geminiRes: Record<string, unknown>,
    fallbackCachedTokens = 0
  ): void {
    const usage = geminiRes.usageMetadata as Record<string, unknown> | undefined;
    if (!usage && fallbackCachedTokens <= 0) {
      return;
    }
    const promptTokens = Number(usage?.promptTokenCount ?? fallbackCachedTokens);
    const completionTokens = Number(usage?.candidatesTokenCount ?? 0);
    const cachedTokens = Math.max(
      Number(usage?.cachedContentTokenCount ?? 0),
      fallbackCachedTokens
    );
    this.telemetry.recordUsage({
      modelId,
      promptTokens: Math.max(promptTokens, cachedTokens),
      completionTokens,
      cachedTokens,
    });
  }

  private async executeWithGeminiPool<T>(
    primaryModel: CatalogModel,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    runner: (
      targetModel: CatalogModel,
      effectiveBody: Record<string, unknown>,
      usedCache: boolean,
      estimatedPrefixTokens: number
    ) => Promise<T>
  ): Promise<T> {
    const projectId = this.requireProjectId();
    const candidates = this.resolveCandidateModels(primaryModel);
    let lastError: unknown;

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx]!;
      if (idx > 0) {
        const previous = candidates[idx - 1]!;
        this.telemetry.recordFallbackRouting(previous.id, candidate.id);
      }

      const prepared = await this.contextCache.prepareCachedRequest({
        config: this.config,
        projectId,
        model: candidate,
        body,
        createRemoteCache: async (cacheUrl, cachePayload, sig) => {
          const res = await this.request(cacheUrl, cachePayload, sig);
          return (await res.json()) as Record<string, unknown>;
        },
        telemetry: this.telemetry,
        signal,
      });

      this.telemetry.recordFixedMainLoopTurn(
        detectRsiModulesForTurn(body, prepared.usedCache)
      );

      try {
        const result = await runner(
          candidate,
          prepared.body,
          prepared.usedCache,
          prepared.estimatedPrefixTokens
        );
        this.telemetry.recordModelSuccess(candidate.id);
        return result;
      } catch (err) {
        // If explicit cachedContent reference expired early upstream, invalidate and retry uncached once.
        if (
          prepared.usedCache &&
          prepared.prefixHash &&
          err instanceof UpstreamApiError &&
          (err.status === 400 || err.status === 404)
        ) {
          this.contextCache.invalidate(prepared.prefixHash);
          this.telemetry.recordContextCacheEvent(
            "fallback",
            this.contextCache.getActiveCount(),
            0
          );
          try {
            const uncachedResult = await runner(candidate, body, false, 0);
            this.telemetry.recordModelSuccess(candidate.id);
            return uncachedResult;
          } catch (retryErr) {
            err = retryErr;
          }
        }

        lastError = err;
        if (err instanceof UpstreamApiError && (err.status === 429 || err.status === 503)) {
          this.telemetry.recordModelFailure(candidate.id, err.status);
          if (idx + 1 < candidates.length) {
            continue;
          }
        }
        throw err;
      }
    }

    throw lastError ?? new Error("All candidate models in pool failed.");
  }

  async generateContent(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const projectId = this.requireProjectId();
    return this.executeWithGeminiPool(
      model,
      body,
      signal,
      async (targetModel, effectiveBody, usedCache, estimatedPrefixTokens) => {
        const url = buildPublisherModelUrl({
          projectId,
          location: this.config.location,
          publisher: targetModel.publisher,
          modelId: targetModel.id,
          action: "generateContent",
          apiVersion: "v1",
        });
        const res = await this.request(url, effectiveBody, signal);
        const json = (await res.json()) as Record<string, unknown>;
        this.recordGeminiResponseUsage(
          targetModel.id,
          json,
          usedCache ? estimatedPrefixTokens : 0
        );
        return json;
      }
    );
  }

  async streamGenerateContentResponse(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    const projectId = this.requireProjectId();
    return this.executeWithGeminiPool(
      model,
      body,
      signal,
      async (targetModel, effectiveBody) => {
        const url = buildPublisherModelUrl({
          projectId,
          location: this.config.location,
          publisher: targetModel.publisher,
          modelId: targetModel.id,
          action: "streamGenerateContent",
          apiVersion: "v1",
          query: { alt: "sse" },
        });
        return this.request(url, effectiveBody, signal);
      }
    );
  }

  async *streamGenerateContent(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>> {
    const res = await this.streamGenerateContentResponse(model, body, signal);
    if (!res.body) {
      return;
    }
    let lastChunkWithUsage: Record<string, unknown> | undefined;
    for await (const frame of parseSseStream(res.body)) {
      if (!frame.data || frame.data === "[DONE]") {
        continue;
      }
      const parsed = JSON.parse(frame.data) as Record<string, unknown>;
      if (parsed.usageMetadata) {
        lastChunkWithUsage = parsed;
      }
      yield parsed;
    }
    if (lastChunkWithUsage) {
      this.recordGeminiResponseUsage(model.id, lastChunkWithUsage, 0);
    }
  }

  async anthropicRawPredict(
    model: CatalogModel,
    body: Record<string, unknown>,
    stream: boolean,
    signal?: AbortSignal
  ): Promise<Response> {
    const url = buildPublisherModelUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      publisher: model.publisher,
      modelId: model.id,
      action: stream ? "streamRawPredict" : "rawPredict",
      apiVersion: "v1",
    });

    const { model: _omitted, ...rest } = body;
    const platformBody: Record<string, unknown> = {
      anthropic_version: "vertex-2023-10-16",
      ...rest,
      stream,
    };

    this.telemetry.recordFixedMainLoopTurn(
      detectRsiModulesForTurn(body, this.config.promptCacheTtl !== "off")
    );

    try {
      const res = await this.request(url, platformBody, signal);
      this.telemetry.recordModelSuccess(model.id);
      return res;
    } catch (err) {
      if (err instanceof UpstreamApiError && (err.status === 429 || err.status === 503)) {
        this.telemetry.recordModelFailure(model.id, err.status);
      }
      throw err;
    }
  }

  async openAiMaasChat(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    const url = buildOpenAiMaasUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      path: "chat/completions",
    });
    return this.request(url, body, signal);
  }

  async predictImagen(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const url = buildPublisherModelUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      publisher: model.publisher,
      modelId: model.id,
      action: "predict",
      apiVersion: "v1",
    });
    const res = await this.request(url, body, signal);
    return (await res.json()) as Record<string, unknown>;
  }
}
