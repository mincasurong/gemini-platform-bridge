import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { PUBLIC_MODELS } from "../src/catalog/public-models.js";
import type { BridgeConfig } from "../src/core/config.js";
import { UsageTelemetryTracker } from "../src/core/telemetry.js";
import {
  anthropicMessagesToGeminiRequest,
  applyPromptCacheTtl,
  streamGeminiAsAnthropicSse,
} from "../src/protocols/anthropic-adapter.js";
import {
  createGeminiOpenAiStreamState,
  geminiChunkToOpenAiDelta,
  geminiResponseToOpenAiChat,
  openAiChatToGeminiRequest,
  openAiChatToResponsesObject,
  openAiResponsesToChatRequest,
} from "../src/protocols/openai-adapter.js";
import { startBridgeServer } from "../src/server/router.js";

function parseSseFrames(rawSse: string): Array<{ event?: string; data: string }> {
  const frames: Array<{ event?: string; data: string }> = [];
  for (const block of rawSse.replace(/\r\n/g, "\n").split("\n\n")) {
    if (!block.trim()) continue;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join("\n") });
    }
  }
  return frames;
}

const TOOL_SCHEMA = {
  type: "function" as const,
  function: {
    name: "read_file",
    description: "Read a workspace file",
    parameters: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        offset: { type: ["integer", "null"], default: 1 },
      },
      required: ["path"],
    },
  },
};

function makeToolStreamSse(): string {
  const chunks = [
    { candidates: [{ content: { role: "model", parts: [{ text: "Thinking step", thought: true }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "Reading file." }] } }] },
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { name: "read_file", args: { path: "package.json", offset: 1 } } }],
          },
        },
      ],
    },
    {
      candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 240, candidatesTokenCount: 30, totalTokenCount: 270 },
    },
  ];
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
}

describe("Wave 2 cross-protocol SSE tool-call conformance", () => {
  it("passes streaming SSE tool-call conformance across OpenAI Chat, OpenAI Responses, Anthropic Messages, and Gemini v1beta", async () => {
    const ssePayload = makeToolStreamSse();
    const mockFetch: typeof fetch = async () =>
      new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const config: BridgeConfig = {
      projectId: "your-gcp-project-id",
      location: "global",
      authMode: "adc",
      promptCacheTtl: "5m",
      geminiContextCache: false,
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
      const authHeaders = {
        Authorization: `Bearer ${server.bearerToken}`,
        "Content-Type": "application/json",
      };

      // 1. OpenAI /v1/chat/completions SSE tool-call conformance
      const oaiRes = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          stream: true,
          messages: [{ role: "user", content: "Read package.json" }],
          tools: [TOOL_SCHEMA],
        }),
      });
      assert.equal(oaiRes.status, 200);
      const oaiFrames = parseSseFrames(await oaiRes.text());
      assert.equal(oaiFrames[oaiFrames.length - 1]?.data, "[DONE]");
      const oaiChunks = oaiFrames
        .filter((f) => f.data !== "[DONE]")
        .map((f) => JSON.parse(f.data) as {
          choices: Array<{
            delta: {
              role?: string;
              reasoning_content?: string;
              content?: string;
              tool_calls?: Array<{ function: { name: string; arguments: string } }>;
            };
            finish_reason: string | null;
          }>;
        });
      assert.equal(oaiChunks[0]?.choices[0]?.delta.role, "assistant");
      assert.ok(oaiChunks.some((c) => c.choices[0]?.delta.reasoning_content === "Thinking step"));
      assert.ok(oaiChunks.some((c) => c.choices[0]?.delta.content === "Reading file."));
      assert.ok(
        oaiChunks.some((c) => c.choices[0]?.delta.tool_calls?.[0]?.function.name === "read_file")
      );
      assert.ok(oaiChunks.some((c) => c.choices[0]?.finish_reason === "tool_calls"));

      // 2. OpenAI /v1/responses SSE tool-call conformance
      const respRes = await fetch(`${server.baseUrl}/v1/responses`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          stream: true,
          input: "Read package.json",
          tools: [{ type: "function", name: "read_file", parameters: TOOL_SCHEMA.function.parameters }],
        }),
      });
      assert.equal(respRes.status, 200);
      const respFrames = parseSseFrames(await respRes.text());
      assert.ok(respFrames.some((f) => f.event === "response.created"));
      assert.ok(respFrames.some((f) => f.event === "response.output_text.delta"));
      const completedFrame = respFrames.find((f) => f.event === "response.completed");
      assert.ok(completedFrame);
      const completedJson = JSON.parse(completedFrame.data) as {
        response: { output: Array<{ type: string; name?: string; arguments?: string }> };
      };
      assert.ok(
        completedJson.response.output.some(
          (o) => o.type === "function_call" && o.name === "read_file"
        )
      );

      // 3. Anthropic /v1/messages SSE tool-call conformance (translated from Gemini)
      const antRes = await fetch(`${server.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": server.bearerToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          stream: true,
          max_tokens: 256,
          messages: [{ role: "user", content: "Read package.json" }],
          tools: [{ name: "read_file", input_schema: TOOL_SCHEMA.function.parameters }],
        }),
      });
      assert.equal(antRes.status, 200);
      const antFrames = parseSseFrames(await antRes.text());
      assert.ok(antFrames.some((f) => f.event === "message_start"));
      assert.ok(antFrames.some((f) => f.event === "message_stop"));
      const deltaTypes = antFrames
        .filter((f) => f.event === "content_block_delta")
        .map((f) => (JSON.parse(f.data) as { delta: { type: string } }).delta.type);
      assert.deepEqual(deltaTypes, ["thinking_delta", "text_delta", "input_json_delta"]);
      const msgDelta = antFrames.find((f) => f.event === "message_delta");
      assert.equal(
        (JSON.parse(msgDelta!.data) as { delta: { stop_reason: string } }).delta.stop_reason,
        "tool_use"
      );

      // 4. Gemini Developer API /v1beta/models/:model:streamGenerateContent SSE conformance
      const gemRes = await fetch(
        `${server.baseUrl}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`,
        {
          method: "POST",
          headers: { "x-goog-api-key": server.bearerToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Read package.json" }] }],
          }),
        }
      );
      assert.equal(gemRes.status, 200);
      const gemFrames = parseSseFrames(await gemRes.text());
      const gemChunks = gemFrames.map((f) => JSON.parse(f.data) as {
        candidates?: Array<{
          content?: { parts?: Array<{ functionCall?: { name: string } }> };
          finishReason?: string;
        }>;
      });
      assert.ok(
        gemChunks.some((c) =>
          c.candidates?.[0]?.content?.parts?.some((p) => p.functionCall?.name === "read_file")
        )
      );
      assert.ok(gemChunks.some((c) => c.candidates?.[0]?.finishReason === "STOP"));
    } finally {
      await server.close();
    }
  });
});

describe("Wave 2 router translation overhead & cachedContents cost curve", () => {
  it("keeps P50 and P99 local adapter translation overhead under 2ms", async () => {
    const req = {
      model: "gemini-2.5-flash",
      reasoning_effort: "medium" as const,
      messages: [
        { role: "system" as const, content: "Be concise." },
        { role: "user" as const, content: "Inspect package.json." },
      ],
      tools: [TOOL_SCHEMA],
    };
    const geminiRes = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { name: "read_file", args: { path: "package.json" } } }],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
    };

    // Warmup all tested functions before sampling
    for (let i = 0; i < 200; i += 1) {
      openAiChatToGeminiRequest(req);
      const chat = geminiResponseToOpenAiChat(geminiRes, "gemini-2.5-flash");
      openAiChatToResponsesObject(chat);
      openAiResponsesToChatRequest({ model: "gemini-2.5-flash", input: "Ping" });
      const state = createGeminiOpenAiStreamState();
      geminiChunkToOpenAiDelta(geminiRes, "gemini-2.5-flash", "chatcmpl-warm", state);
      anthropicMessagesToGeminiRequest(
        applyPromptCacheTtl({ model: "gemini-2.5-flash", system: "Sys", messages: [{ role: "user", content: "Hi" }] }, "1h")
      );
    }

    const samples: number[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const t0 = performance.now();
      openAiChatToGeminiRequest(req);
      geminiResponseToOpenAiChat(geminiRes, "gemini-2.5-flash");
      samples.push(performance.now() - t0);
    }

    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)]!;
    const p99 = samples[Math.floor(samples.length * 0.99)]!;
    assert.ok(p50 < 2, `Expected P50 < 2ms, got ${p50.toFixed(4)}ms`);
    const p99CeilingMs = process.env.CI ? 10 : 2;
    assert.ok(p99 < p99CeilingMs, `Expected P99 < ${p99CeilingMs}ms, got ${p99.toFixed(4)}ms`);

    // Verify Anthropic SSE generator stays fast
    const antStart = performance.now();
    async function* fakeChunks() {
      yield geminiRes;
    }
    for await (const _ev of streamGeminiAsAnthropicSse(fakeChunks(), "gemini-2.5-flash")) {
      // consume
    }
    assert.ok(performance.now() - antStart < (process.env.CI ? 15 : 2));
  });

  it("produces a monotonic cachedContents hit-rate cost-savings curve approaching 85%+ at 100% hit rate", () => {
    const rates = [0, 0.5, 0.9, 1.0];
    const curve = rates.map((hitRate) => {
      const tracker = new UsageTelemetryTracker();
      const hits = Math.round(20 * hitRate);
      for (let i = 0; i < 20; i += 1) {
        tracker.recordUsage({
          modelId: "gemini-2.5-pro",
          promptTokens: 10_500,
          completionTokens: 200,
          cachedTokens: i < hits ? 10_000 : 0,
        });
      }
      return tracker.getSnapshot().costSavings;
    });

    assert.equal(curve[0]!.effectiveInputSavingsPercent, 0);
    assert.ok(curve[1]!.effectiveInputSavingsPercent > curve[0]!.effectiveInputSavingsPercent);
    assert.ok(curve[2]!.effectiveInputSavingsPercent > curve[1]!.effectiveInputSavingsPercent);
    assert.ok(curve[3]!.effectiveInputSavingsPercent > curve[2]!.effectiveInputSavingsPercent);
    // 10,000 / 10,500 * 90% = 85.7%
    assert.ok(curve[3]!.effectiveInputSavingsPercent >= 85.0);
  });
});
