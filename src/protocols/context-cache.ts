import crypto from "node:crypto";
import type { BridgeConfig } from "../core/config.js";
import type { UsageTelemetryTracker } from "../core/telemetry.js";
import {
  buildCachedContentsUrl,
  buildPublisherModelResourceName,
  type PromptCacheTtl,
} from "../core/validation.js";
import type { CatalogModel } from "../catalog/public-models.js";

export const DEFAULT_MIN_CACHE_TOKENS = 2048;
const MAX_CACHE_ENTRIES = 256;
const EXPIRY_SAFETY_BUFFER_MS = 15_000;
const NEGATIVE_CACHE_COOLDOWN_MS = 300_000;

export interface CachedContentEntry {
  name: string;
  modelId: string;
  prefixHash: string;
  estimatedTokens: number;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface PreparedCachedRequest {
  body: Record<string, unknown>;
  usedCache: boolean;
  cacheHit: boolean;
  cacheName?: string;
  prefixHash?: string;
  estimatedPrefixTokens: number;
}

export function estimateGeminiPrefixTokens(body: Record<string, unknown>): number {
  let charCount = 0;
  if (body.systemInstruction !== undefined) {
    charCount += JSON.stringify(body.systemInstruction).length;
  }
  if (body.tools !== undefined) {
    charCount += JSON.stringify(body.tools).length;
  }
  if (body.toolConfig !== undefined) {
    charCount += JSON.stringify(body.toolConfig).length;
  }
  if (charCount === 0) {
    return 0;
  }
  // Standard ~3.5 characters per token estimate across English + JSON tool schemas.
  return Math.ceil(charCount / 3.5);
}

export function computeGeminiPrefixHash(params: {
  projectId: string;
  location: string;
  modelId: string;
  systemInstruction?: unknown;
  tools?: unknown;
  toolConfig?: unknown;
}): string {
  const hash = crypto.createHash("sha256");
  hash.update(params.projectId);
  hash.update("\0");
  hash.update(params.location);
  hash.update("\0");
  hash.update(params.modelId);
  hash.update("\0");
  hash.update(JSON.stringify(params.systemInstruction ?? null));
  hash.update("\0");
  hash.update(JSON.stringify(params.tools ?? null));
  hash.update("\0");
  hash.update(JSON.stringify(params.toolConfig ?? null));
  return hash.digest("hex");
}

export function stripPrefixForCachedContent(
  body: Record<string, unknown>,
  cachedContentName: string
): Record<string, unknown> {
  const {
    systemInstruction: _sys,
    tools: _tools,
    toolConfig: _toolCfg,
    ...rest
  } = body;
  return {
    ...rest,
    cachedContent: cachedContentName,
  };
}

export function ttlToDurationSeconds(ttl: PromptCacheTtl): { ttlString: string; durationMs: number } {
  if (ttl === "1h") {
    return { ttlString: "3600s", durationMs: 3_600_000 };
  }
  return { ttlString: "300s", durationMs: 300_000 };
}

export class GeminiContextCacheManager {
  private readonly entries = new Map<string, CachedContentEntry>();
  private readonly negativeCacheUntil = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  getActiveCount(nowMs = this.now()): number {
    this.pruneExpired(nowMs);
    return this.entries.size;
  }

  invalidate(prefixHash: string): void {
    this.entries.delete(prefixHash);
  }

  clear(): void {
    this.entries.clear();
    this.negativeCacheUntil.clear();
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAtMs - nowMs <= EXPIRY_SAFETY_BUFFER_MS) {
        this.entries.delete(key);
      }
    }
    for (const [key, untilMs] of this.negativeCacheUntil.entries()) {
      if (nowMs >= untilMs) {
        this.negativeCacheUntil.delete(key);
      }
    }
  }

  async prepareCachedRequest(params: {
    config: BridgeConfig;
    projectId: string;
    model: CatalogModel;
    body: Record<string, unknown>;
    createRemoteCache: (
      url: string,
      payload: Record<string, unknown>,
      signal?: AbortSignal
    ) => Promise<Record<string, unknown>>;
    telemetry?: UsageTelemetryTracker;
    signal?: AbortSignal;
  }): Promise<PreparedCachedRequest> {
    const { config, projectId, model, body, createRemoteCache, telemetry, signal } = params;
    const cacheEnabled = config.promptCacheTtl !== "off" && config.geminiContextCache !== false;
    const minTokens = config.minCacheTokens ?? DEFAULT_MIN_CACHE_TOKENS;

    if (
      !cacheEnabled ||
      model.protocol !== "gemini" ||
      typeof body.cachedContent === "string"
    ) {
      return { body, usedCache: false, cacheHit: false, estimatedPrefixTokens: 0 };
    }

    const estimatedPrefixTokens = estimateGeminiPrefixTokens(body);
    if (estimatedPrefixTokens < minTokens) {
      return { body, usedCache: false, cacheHit: false, estimatedPrefixTokens };
    }

    const nowMs = this.now();
    this.pruneExpired(nowMs);

    const prefixHash = computeGeminiPrefixHash({
      projectId,
      location: config.location,
      modelId: model.id,
      systemInstruction: body.systemInstruction,
      tools: body.tools,
      toolConfig: body.toolConfig,
    });

    const negativeUntil = this.negativeCacheUntil.get(prefixHash);
    if (negativeUntil !== undefined && nowMs < negativeUntil) {
      return { body, usedCache: false, cacheHit: false, prefixHash, estimatedPrefixTokens };
    }

    const existing = this.entries.get(prefixHash);
    if (existing && existing.expiresAtMs - nowMs > EXPIRY_SAFETY_BUFFER_MS) {
      telemetry?.recordContextCacheEvent("hit", this.entries.size, existing.estimatedTokens);
      return {
        body: stripPrefixForCachedContent(body, existing.name),
        usedCache: true,
        cacheHit: true,
        cacheName: existing.name,
        prefixHash,
        estimatedPrefixTokens: existing.estimatedTokens,
      };
    }

    telemetry?.recordContextCacheEvent("miss", this.entries.size, 0);

    const { ttlString, durationMs } = ttlToDurationSeconds(config.promptCacheTtl);
    const cacheUrl = buildCachedContentsUrl({
      projectId,
      location: config.location,
      apiVersion: "v1",
    });
    const modelResource = buildPublisherModelResourceName({
      projectId,
      location: config.location,
      publisher: model.publisher,
      modelId: model.id,
    });

    const createPayload: Record<string, unknown> = {
      model: modelResource,
      ttl: ttlString,
    };
    if (body.systemInstruction !== undefined) {
      createPayload.systemInstruction = body.systemInstruction;
    }
    if (body.tools !== undefined) {
      createPayload.tools = body.tools;
    }
    if (body.toolConfig !== undefined) {
      createPayload.toolConfig = body.toolConfig;
    }

    try {
      const created = await createRemoteCache(cacheUrl, createPayload, signal);
      const cacheName = typeof created.name === "string" ? created.name.trim() : "";
      if (!cacheName) {
        throw new Error("Upstream cachedContents response did not include a resource name.");
      }

      const usageMeta = created.usageMetadata as { totalTokenCount?: number } | undefined;
      const reportedTokens = Number(usageMeta?.totalTokenCount ?? estimatedPrefixTokens);
      const expireTimeStr = typeof created.expireTime === "string" ? created.expireTime : "";
      const parsedExpire = expireTimeStr ? Date.parse(expireTimeStr) : Number.NaN;
      const expiresAtMs = Number.isFinite(parsedExpire) ? parsedExpire : nowMs + durationMs;

      if (this.entries.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey) {
          this.entries.delete(oldestKey);
        }
      }

      const entry: CachedContentEntry = {
        name: cacheName,
        modelId: model.id,
        prefixHash,
        estimatedTokens: reportedTokens > 0 ? reportedTokens : estimatedPrefixTokens,
        createdAtMs: nowMs,
        expiresAtMs,
      };
      this.entries.set(prefixHash, entry);
      telemetry?.recordContextCacheEvent("create", this.entries.size, 0);

      return {
        body: stripPrefixForCachedContent(body, cacheName),
        usedCache: true,
        cacheHit: false,
        cacheName,
        prefixHash,
        estimatedPrefixTokens: entry.estimatedTokens,
      };
    } catch {
      this.negativeCacheUntil.set(prefixHash, nowMs + NEGATIVE_CACHE_COOLDOWN_MS);
      telemetry?.recordContextCacheEvent("fallback", this.entries.size, 0);
      return { body, usedCache: false, cacheHit: false, prefixHash, estimatedPrefixTokens };
    }
  }
}
