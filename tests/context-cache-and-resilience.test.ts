import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PUBLIC_MODELS } from "../src/catalog/public-models.js";
import type { BridgeConfig } from "../src/core/config.js";
import { UsageTelemetryTracker } from "../src/core/telemetry.js";
import { buildCachedContentsUrl } from "../src/core/validation.js";
import { estimateGeminiPrefixTokens } from "../src/protocols/context-cache.js";
import { startBridgeServer } from "../src/server/router.js";

describe("Explicit Gemini Context Caching (cachedContents >= 2,048 tokens)", () => {
  it("constructs validated cachedContents URLs and estimates prefix token counts", () => {
    assert.equal(
      buildCachedContentsUrl({ projectId: "your-gcp-project-id", location: "global" }),
      "https://aiplatform.googleapis.com/v1/projects/your-gcp-project-id/locations/global/cachedContents"
    );
    assert.equal(
      buildCachedContentsUrl({ projectId: "your-gcp-project-id", location: "eu" }),
      "https://eu-aiplatform.googleapis.com/v1/projects/your-gcp-project-id/locations/eu/cachedContents"
    );

    const smallTokens = estimateGeminiPrefixTokens({
      systemInstruction: { parts: [{ text: "Short prompt" }] },
    });
    assert.ok(smallTokens > 0 && smallTokens < 100);

    const largeText = "System specification rule. ".repeat(400);
    const largeTokens = estimateGeminiPrefixTokens({
      systemInstruction: { parts: [{ text: largeText }] },
    });
    assert.ok(largeTokens >= 2048);
  });

  it("creates cachedContents on turn 1, reuses cache on turn 2, and reports 90% savings in GET /v1/usage", async () => {
    const upstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      upstreamCalls.push({ url, body });

      if (url.endsWith("/cachedContents")) {
        return new Response(
          JSON.stringify({
            name: "projects/your-gcp-project-id/locations/global/cachedContents/cache_abc123",
            expireTime: new Date(Date.now() + 300_000).toISOString(),
            usageMetadata: { totalTokenCount: 3000 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Cached turn OK" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 3100,
            candidatesTokenCount: 25,
            cachedContentTokenCount: 3000,
            totalTokenCount: 3125,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const config: BridgeConfig = {
      projectId: "your-gcp-project-id",
      location: "global",
      authMode: "adc",
      promptCacheTtl: "5m",
      geminiContextCache: true,
      minCacheTokens: 2048,
      port: 0,
    };

    const server = await startBridgeServer({
      config,
      host: "127.0.0.1",
      port: 0,
      catalog: PUBLIC_MODELS,
      platformClientOptions: {
        fetchImpl: mockFetch,
        authHeadersProvider: async () => ({
          Authorization: "Bearer synthetic-test-token",
          "x-goog-user-project": "your-gcp-project-id",
        }),
      },
    });

    try {
      const largeSystemPrompt = "Detailed architecture & tool specification. ".repeat(250);
      const authHeaders = {
        Authorization: `Bearer ${server.bearerToken}`,
        "Content-Type": "application/json",
      };

      // Turn 1: creates cachedContents + calls generateContent with cachedContent reference
      const res1 = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          reasoning_effort: "medium",
          messages: [
            { role: "system", content: largeSystemPrompt },
            { role: "user", content: "Turn 1 question" },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "inspect_repo",
                description: "Inspect repository state",
                parameters: { type: "object", properties: { path: { type: "string" } } },
              },
            },
          ],
        }),
      });
      assert.equal(res1.status, 200);

      // Turn 2: reuses existing cachedContents without calling POST /cachedContents again!
      const res2 = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          reasoning_effort: "medium",
          messages: [
            { role: "system", content: largeSystemPrompt },
            { role: "user", content: "Turn 2 follow-up" },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "inspect_repo",
                description: "Inspect repository state",
                parameters: { type: "object", properties: { path: { type: "string" } } },
              },
            },
          ],
        }),
      });
      assert.equal(res2.status, 200);

      // Verify exactly 1 cachedContents creation call + 2 generateContent calls
      const cacheCreateCalls = upstreamCalls.filter((c) => c.url.endsWith("/cachedContents"));
      const genCalls = upstreamCalls.filter((c) => c.url.includes(":generateContent"));
      assert.equal(cacheCreateCalls.length, 1);
      assert.equal(genCalls.length, 2);

      // Both generateContent calls must reference cachedContent and omit duplicate systemInstruction/tools
      for (const call of genCalls) {
        assert.equal(
          call.body.cachedContent,
          "projects/your-gcp-project-id/locations/global/cachedContents/cache_abc123"
        );
        assert.equal("systemInstruction" in call.body, false);
        assert.equal("tools" in call.body, false);
      }

      // Query GET /v1/usage telemetry
      const usageRes = await fetch(`${server.baseUrl}/v1/usage`, {
        headers: { Authorization: `Bearer ${server.bearerToken}` },
      });
      assert.equal(usageRes.status, 200);
      const usage = (await usageRes.json()) as {
        totalRequests: number;
        cachedTokens: number;
        contextCache: { creations: number; hits: number; misses: number; savedPromptTokens: number };
        costSavings: { estimatedSavedUsd: number; effectiveInputSavingsPercent: number };
        rsiGalaxyFixedMainLoop: {
          invariantExecutions: number;
          moduleActivations: Record<string, number>;
        };
      };

      assert.equal(usage.totalRequests, 2);
      assert.equal(usage.cachedTokens, 6000);
      assert.equal(usage.contextCache.creations, 1);
      assert.equal(usage.contextCache.hits, 1);
      assert.equal(usage.contextCache.misses, 1);
      assert.equal(usage.contextCache.savedPromptTokens, 3000);
      assert.ok(usage.costSavings.estimatedSavedUsd > 0);
      assert.ok(usage.costSavings.effectiveInputSavingsPercent > 80);
      assert.equal(usage.rsiGalaxyFixedMainLoop.invariantExecutions, 2);
      assert.equal(usage.rsiGalaxyFixedMainLoop.moduleActivations.Prompt, 2);
      assert.equal(usage.rsiGalaxyFixedMainLoop.moduleActivations.Plan, 2);
      assert.equal(usage.rsiGalaxyFixedMainLoop.moduleActivations.Tool, 2);
      assert.equal(usage.rsiGalaxyFixedMainLoop.moduleActivations.Memory, 2);
    } finally {
      await server.close();
    }
  });
});

describe("Adaptive Multi-Pool Circuit Breaker on transient 429/503", () => {
  it("trips circuit after threshold failures and routes automatically to fallback models", async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const match = /\/models\/([^/:]+):generateContent/.exec(url);
      const modelId = match?.[1] ?? "unknown";
      calledModels.push(modelId);

      if (modelId === "gemini-2.5-pro") {
        return new Response("RESOURCE_EXHAUSTED", { status: 429 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: `Fallback served by ${modelId}` }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const config: BridgeConfig = {
      projectId: "your-gcp-project-id",
      location: "global",
      authMode: "adc",
      promptCacheTtl: "5m",
      fallbackModels: ["gemini-2.5-flash", "gemini-2.5-flash-lite"],
      circuitBreakerThreshold: 1,
      circuitBreakerCooldownMs: 60_000,
      port: 0,
    };

    const server = await startBridgeServer({
      config,
      host: "127.0.0.1",
      port: 0,
      catalog: PUBLIC_MODELS,
      platformClientOptions: {
        fetchImpl: mockFetch,
        retryOptions: { maxRetries: 0 },
        authHeadersProvider: async () => ({
          Authorization: "Bearer synthetic-test-token",
          "x-goog-user-project": "your-gcp-project-id",
        }),
      },
    });

    try {
      const authHeaders = {
        Authorization: `Bearer ${server.bearerToken}`,
        "Content-Type": "application/json",
      };

      // Request 1: gemini-2.5-pro returns 429 -> circuit trips open -> falls back to gemini-2.5-flash
      const r1 = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          messages: [{ role: "user", content: "Request 1" }],
        }),
      });
      assert.equal(r1.status, 200);
      const j1 = (await r1.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(j1.choices[0]!.message.content, "Fallback served by gemini-2.5-flash");

      // Request 2: gemini-2.5-pro circuit is already OPEN, so router immediately dispatches to gemini-2.5-flash!
      const r2 = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gemini-2.5-pro",
          messages: [{ role: "user", content: "Request 2" }],
        }),
      });
      assert.equal(r2.status, 200);

      assert.deepEqual(calledModels, [
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.5-flash",
      ]);

      const snapshot = server.getUsageSnapshot();
      assert.equal(snapshot.circuitBreaker.models["gemini-2.5-pro"]?.state, "open");
      assert.equal(snapshot.circuitBreaker.totalTrips, 1);
      assert.equal(snapshot.circuitBreaker.totalFallbackRoutings, 1);
    } finally {
      await server.close();
    }
  });

  it("transitions open circuit to half-open after cooldownMs and closes on recovery", () => {
    let clock = 1_000_000;
    const tracker = new UsageTelemetryTracker({
      failureThreshold: 2,
      cooldownMs: 5_000,
      fallbackPool: ["gemini-2.5-flash"],
      now: () => clock,
    });

    tracker.recordModelFailure("gemini-2.5-pro", 429);
    assert.equal(tracker.isModelAvailable("gemini-2.5-pro"), true);
    tracker.recordModelFailure("gemini-2.5-pro", 429);
    assert.equal(tracker.isModelAvailable("gemini-2.5-pro"), false);

    // Advance past cooldown -> half-open
    clock += 5_500;
    assert.equal(tracker.isModelAvailable("gemini-2.5-pro"), true);
    assert.equal(tracker.getSnapshot().circuitBreaker.models["gemini-2.5-pro"]?.state, "half-open");

    tracker.recordModelSuccess("gemini-2.5-pro");
    assert.equal(tracker.getSnapshot().circuitBreaker.models["gemini-2.5-pro"]?.state, "closed");
  });
});
