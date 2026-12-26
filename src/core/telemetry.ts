export type CircuitState = "closed" | "open" | "half-open";

export type RsiModuleName = "Prompt" | "Plan" | "Tool" | "Memory" | "Compact";

export interface CircuitBreakerModelState {
  modelId: string;
  state: CircuitState;
  consecutiveFailures: number;
  totalTrips: number;
  totalFallbacksFrom: number;
  totalFallbacksTo: number;
  lastErrorStatus?: number;
  openedAtMs?: number;
  cooldownRemainingMs: number;
}

export interface ModelUsageEntry {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  estimatedSavedUsd: number;
}

export interface UsageTelemetrySnapshot {
  startedAt: string;
  totalRequests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  contextCache: {
    enabled: boolean;
    minCacheTokens: number;
    activeEntries: number;
    creations: number;
    hits: number;
    misses: number;
    fallbacks: number;
    savedPromptTokens: number;
  };
  costSavings: {
    cachedDiscountRatio: number;
    unoptimizedInputCostUsd: number;
    actualInputCostUsd: number;
    estimatedSavedUsd: number;
    effectiveInputSavingsPercent: number;
  };
  circuitBreaker: {
    failureThreshold: number;
    cooldownMs: number;
    fallbackPool: string[];
    totalTrips: number;
    totalFallbackRoutings: number;
    models: Record<string, CircuitBreakerModelState>;
  };
  rsiGalaxyFixedMainLoop: {
    invariantExecutions: number;
    moduleActivations: Record<RsiModuleName, number>;
  };
  byModel: Record<string, ModelUsageEntry>;
}

const CACHED_INPUT_DISCOUNT_RATIO = 0.9;

/**
 * Publicly documented GA input token rates (USD per 1M input tokens) for cost-savings telemetry.
 */
export function getPublicModelInputRatePerMillion(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (lower.includes("gemini-2.5-pro")) return 1.25;
  if (lower.includes("gemini-2.5-flash-lite")) return 0.1;
  if (lower.includes("gemini-2.5-flash")) return 0.3;
  if (lower.includes("gemini-2.0-flash")) return 0.15;
  if (lower.includes("claude-3-5-haiku@20241022") || lower.includes("haiku")) return 0.8;
  if (lower.includes("claude-")) return 3.0;
  return 0.5;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

interface InternalCircuitEntry {
  state: CircuitState;
  consecutiveFailures: number;
  totalTrips: number;
  totalFallbacksFrom: number;
  totalFallbacksTo: number;
  lastErrorStatus?: number;
  openedAtMs?: number;
}

export interface UsageTelemetryOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  fallbackPool?: readonly string[];
  contextCacheEnabled?: boolean;
  minCacheTokens?: number;
  now?: () => number;
}

export class UsageTelemetryTracker {
  readonly startedAt: string;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly fallbackPool: string[];
  readonly contextCacheEnabled: boolean;
  readonly minCacheTokens: number;
  private readonly now: () => number;

  private totalRequests = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private cachedTokens = 0;

  private cacheActiveEntries = 0;
  private cacheCreations = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private cacheFallbacks = 0;
  private savedPromptTokens = 0;

  private unoptimizedInputCostUsd = 0;
  private estimatedSavedUsd = 0;

  private totalFallbackRoutings = 0;
  private invariantExecutions = 0;
  private readonly moduleActivations: Record<RsiModuleName, number> = {
    Prompt: 0,
    Plan: 0,
    Tool: 0,
    Memory: 0,
    Compact: 0,
  };

  private readonly byModel = new Map<string, ModelUsageEntry>();
  private readonly circuits = new Map<string, InternalCircuitEntry>();

  constructor(options: UsageTelemetryOptions = {}) {
    this.startedAt = new Date().toISOString();
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 2);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 30_000);
    this.fallbackPool = [...(options.fallbackPool ?? [])];
    this.contextCacheEnabled = options.contextCacheEnabled ?? true;
    this.minCacheTokens = options.minCacheTokens ?? 2048;
    this.now = options.now ?? Date.now;
  }

  private getOrCreateCircuit(modelId: string): InternalCircuitEntry {
    let entry = this.circuits.get(modelId);
    if (!entry) {
      entry = {
        state: "closed",
        consecutiveFailures: 0,
        totalTrips: 0,
        totalFallbacksFrom: 0,
        totalFallbacksTo: 0,
      };
      this.circuits.set(modelId, entry);
    }
    return entry;
  }

  isModelAvailable(modelId: string, nowMs = this.now()): boolean {
    const entry = this.circuits.get(modelId);
    if (!entry || entry.state === "closed" || entry.state === "half-open") {
      return true;
    }
    if (entry.openedAtMs !== undefined && nowMs - entry.openedAtMs >= this.cooldownMs) {
      entry.state = "half-open";
      return true;
    }
    return false;
  }

  /**
   * Orders `[primaryModel, ...fallbackPool]` so healthy/half-open models are tried first,
   * while keeping tripped models at the tail as a fail-safe if all candidates are cooling down.
   */
  resolveCandidatePool(
    primaryModelId: string,
    extraFallbacks: readonly string[] = [],
    nowMs = this.now()
  ): string[] {
    const unique = new Set<string>([
      primaryModelId,
      ...extraFallbacks,
      ...this.fallbackPool,
    ]);
    const available: string[] = [];
    const coolingDown: string[] = [];
    for (const candidate of unique) {
      if (this.isModelAvailable(candidate, nowMs)) {
        available.push(candidate);
      } else {
        coolingDown.push(candidate);
      }
    }
    return [...available, ...coolingDown];
  }

  recordModelSuccess(modelId: string): void {
    const entry = this.getOrCreateCircuit(modelId);
    entry.consecutiveFailures = 0;
    entry.state = "closed";
    entry.openedAtMs = undefined;
  }

  recordModelFailure(modelId: string, status: number, nowMs = this.now()): CircuitState {
    const entry = this.getOrCreateCircuit(modelId);
    entry.lastErrorStatus = status;
    if (status === 429 || status === 503) {
      entry.consecutiveFailures += 1;
      if (entry.state === "half-open" || entry.consecutiveFailures >= this.failureThreshold) {
        entry.state = "open";
        entry.openedAtMs = nowMs;
        entry.totalTrips += 1;
      }
    }
    return entry.state;
  }

  recordFallbackRouting(fromModelId: string, toModelId: string): void {
    this.totalFallbackRoutings += 1;
    this.getOrCreateCircuit(fromModelId).totalFallbacksFrom += 1;
    this.getOrCreateCircuit(toModelId).totalFallbacksTo += 1;
  }

  recordContextCacheEvent(
    event: "hit" | "miss" | "create" | "fallback",
    activeEntries: number,
    savedTokens = 0
  ): void {
    this.cacheActiveEntries = activeEntries;
    if (event === "hit") {
      this.cacheHits += 1;
      this.savedPromptTokens += Math.max(0, savedTokens);
    } else if (event === "miss") {
      this.cacheMisses += 1;
    } else if (event === "create") {
      this.cacheCreations += 1;
    } else if (event === "fallback") {
      this.cacheFallbacks += 1;
    }
  }

  recordFixedMainLoopTurn(activeModules: readonly RsiModuleName[]): void {
    this.invariantExecutions += 1;
    for (const mod of activeModules) {
      this.moduleActivations[mod] = (this.moduleActivations[mod] ?? 0) + 1;
    }
  }

  recordUsage(params: {
    modelId: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
  }): void {
    const prompt = Math.max(0, Math.floor(params.promptTokens || 0));
    const completion = Math.max(0, Math.floor(params.completionTokens || 0));
    const cached = Math.min(prompt, Math.max(0, Math.floor(params.cachedTokens || 0)));

    this.totalRequests += 1;
    this.promptTokens += prompt;
    this.completionTokens += completion;
    this.cachedTokens += cached;

    const rate = getPublicModelInputRatePerMillion(params.modelId);
    const fullInputCost = (prompt / 1_000_000) * rate;
    const savedUsd = (cached / 1_000_000) * rate * CACHED_INPUT_DISCOUNT_RATIO;

    this.unoptimizedInputCostUsd += fullInputCost;
    this.estimatedSavedUsd += savedUsd;

    const existing = this.byModel.get(params.modelId) ?? {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      estimatedSavedUsd: 0,
    };
    existing.requests += 1;
    existing.promptTokens += prompt;
    existing.completionTokens += completion;
    existing.cachedTokens += cached;
    existing.estimatedSavedUsd = roundUsd(existing.estimatedSavedUsd + savedUsd);
    this.byModel.set(params.modelId, existing);
  }

  getSnapshot(nowMs = this.now()): UsageTelemetrySnapshot {
    const modelsSnapshot: Record<string, CircuitBreakerModelState> = {};
    let totalTrips = 0;

    for (const [modelId, entry] of this.circuits.entries()) {
      totalTrips += entry.totalTrips;
      let state = entry.state;
      let cooldownRemainingMs = 0;
      if (state === "open" && entry.openedAtMs !== undefined) {
        const elapsed = nowMs - entry.openedAtMs;
        if (elapsed >= this.cooldownMs) {
          state = "half-open";
        } else {
          cooldownRemainingMs = Math.max(0, this.cooldownMs - elapsed);
        }
      }
      modelsSnapshot[modelId] = {
        modelId,
        state,
        consecutiveFailures: entry.consecutiveFailures,
        totalTrips: entry.totalTrips,
        totalFallbacksFrom: entry.totalFallbacksFrom,
        totalFallbacksTo: entry.totalFallbacksTo,
        lastErrorStatus: entry.lastErrorStatus,
        openedAtMs: entry.openedAtMs,
        cooldownRemainingMs,
      };
    }

    const byModelRecord: Record<string, ModelUsageEntry> = {};
    for (const [modelId, usage] of this.byModel.entries()) {
      byModelRecord[modelId] = { ...usage };
    }

    const actualInputCostUsd = Math.max(0, this.unoptimizedInputCostUsd - this.estimatedSavedUsd);
    const effectiveSavingsPercent =
      this.unoptimizedInputCostUsd > 0
        ? Math.round((this.estimatedSavedUsd / this.unoptimizedInputCostUsd) * 1000) / 10
        : 0;

    return {
      startedAt: this.startedAt,
      totalRequests: this.totalRequests,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      cachedTokens: this.cachedTokens,
      contextCache: {
        enabled: this.contextCacheEnabled,
        minCacheTokens: this.minCacheTokens,
        activeEntries: this.cacheActiveEntries,
        creations: this.cacheCreations,
        hits: this.cacheHits,
        misses: this.cacheMisses,
        fallbacks: this.cacheFallbacks,
        savedPromptTokens: this.savedPromptTokens,
      },
      costSavings: {
        cachedDiscountRatio: CACHED_INPUT_DISCOUNT_RATIO,
        unoptimizedInputCostUsd: roundUsd(this.unoptimizedInputCostUsd),
        actualInputCostUsd: roundUsd(actualInputCostUsd),
        estimatedSavedUsd: roundUsd(this.estimatedSavedUsd),
        effectiveInputSavingsPercent: effectiveSavingsPercent,
      },
      circuitBreaker: {
        failureThreshold: this.failureThreshold,
        cooldownMs: this.cooldownMs,
        fallbackPool: [...this.fallbackPool],
        totalTrips,
        totalFallbackRoutings: this.totalFallbackRoutings,
        models: modelsSnapshot,
      },
      rsiGalaxyFixedMainLoop: {
        invariantExecutions: this.invariantExecutions,
        moduleActivations: { ...this.moduleActivations },
      },
      byModel: byModelRecord,
    };
  }
}
