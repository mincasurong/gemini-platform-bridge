import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PUBLIC_MODELS } from "../src/catalog/public-models.js";
import type { BridgeConfig } from "../src/core/config.js";
import {
  anthropicMessagesToGeminiRequest,
  applyPromptCacheTtl,
  geminiResponseToAnthropicMessage,
} from "../src/protocols/anthropic-adapter.js";
import { parseGeminiDeveloperRoute } from "../src/protocols/gemini-adapter.js";
import {
  geminiResponseToOpenAiChat,
  openAiChatToGeminiRequest,
} from "../src/protocols/openai-adapter.js";
import { buildAttributionHeaders } from "../src/protocols/platform-client.js";
import { startBridgeServer } from "../src/server/router.js";

const TEST_CONFIG: BridgeConfig = {
  projectId: "your-gcp-project-id",
  location: "eu",
  authMode: "adc",
  promptCacheTtl: "1h",
  trackingId: "team-platform-qa",
  port: 0,
};

describe("protocol translation & prompt cache TTL", () => {
  it("builds usage attribution x-goog-api-client header with optional tracking ID", () => {
    const withId = buildAttributionHeaders("eng-team-1", "0.1.0");
    assert.equal(withId["x-goog-api-client"], "gemini-platform-bridge/0.1.0 gpb-track/eng-team-1");

    const withoutId = buildAttributionHeaders(undefined, "0.1.0");
    assert.equal(withoutId["x-goog-api-client"], "gemini-platform-bridge/0.1.0");
  });

  it("translates OpenAI chat messages, tools, and reasoning_effort to Gemini format and back", () => {
    const geminiReq = openAiChatToGeminiRequest({
      model: "gemini-2.5-pro",
      messages: [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Check weather in Seoul" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Fetch weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
      tool_choice: "required",
      reasoning_effort: "medium",
      max_completion_tokens: 1024,
    });

    assert.deepEqual(geminiReq.systemInstruction, { parts: [{ text: "You are concise." }] });
    assert.equal((geminiReq.generationConfig as { maxOutputTokens: number }).maxOutputTokens, 1024);
    assert.deepEqual(geminiReq.toolConfig, { functionCallingConfig: { mode: "ANY" } });

    const openAiRes = geminiResponseToOpenAiChat(
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { text: "Thinking...", thought: true },
                { functionCall: { name: "get_weather", args: { city: "Seoul" } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 25,
          candidatesTokenCount: 12,
          totalTokenCount: 37,
          cachedContentTokenCount: 10,
        },
      },
      "gemini-2.5-pro"
    );

    const choices = openAiRes.choices as Array<{
      finish_reason: string;
      message: { reasoning_content?: string; tool_calls?: Array<{ function: { name: string } }> };
    }>;
    assert.equal(choices[0]!.finish_reason, "tool_calls");
    assert.equal(choices[0]!.message.reasoning_content, "Thinking...");
    assert.equal(choices[0]!.message.tool_calls?.[0]?.function.name, "get_weather");
  });

  it("applies Anthropic prompt cache TTL controls (5m / 1h / off)", () => {
    const baseBody = {
      model: "claude-sonnet-4@20250514",
      system: "Follow security rules.",
      tools: [{ name: "read_file", input_schema: { type: "object" } }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }],
        },
      ],
    };

    const with1h = applyPromptCacheTtl(baseBody, "1h") as {
      system: Array<{ cache_control?: { ttl?: string } }>;
      tools: Array<{ cache_control?: { ttl?: string } }>;
      messages: Array<{ content: Array<{ cache_control?: { ttl?: string } }> }>;
    };
    assert.equal(with1h.system[0]!.cache_control?.ttl, "1h");
    assert.equal(with1h.tools[0]!.cache_control?.ttl, "1h");
    assert.equal(with1h.messages[0]!.content[0]!.cache_control?.ttl, "1h");

    const withOff = applyPromptCacheTtl(with1h, "off") as {
      system: Array<{ cache_control?: unknown }>;
      tools: Array<{ cache_control?: unknown }>;
      messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
    };
    assert.equal(withOff.system[0]!.cache_control, undefined);
    assert.equal(withOff.tools[0]!.cache_control, undefined);
    assert.equal(withOff.messages[0]!.content[0]!.cache_control, undefined);
  });

  it("translates Anthropic Messages to Gemini and parses Gemini Developer API routes", () => {
    const geminiReq = anthropicMessagesToGeminiRequest({
      system: [{ type: "text", text: "Be precise." }],
      messages: [{ role: "user", content: [{ type: "text", text: "2+2?" }] }],
      max_tokens: 256,
    });
    assert.deepEqual(geminiReq.systemInstruction, { parts: [{ text: "Be precise." }] });

    const anthropicMsg = geminiResponseToAnthropicMessage(
      {
        candidates: [{ content: { parts: [{ text: "4" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      },
      "gemini-2.5-flash"
    );
    assert.equal(anthropicMsg.stop_reason, "end_turn");
    assert.deepEqual(anthropicMsg.content, [{ type: "text", text: "4" }]);

    const route = parseGeminiDeveloperRoute("/v1beta/models/gemini-2.5-flash:streamGenerateContent");
    assert.deepEqual(route, { modelId: "gemini-2.5-flash", action: "streamGenerateContent" });
  });
});

describe("hardened 127.0.0.1 loopback router end-to-end (mocked Gemini platform upstream)", () => {
  it("enforces bearer auth and routes OpenAI, Responses, Images, Anthropic, and Gemini APIs", async () => {
    const capturedCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedCalls.push({ url, headers, body });

      if (url.includes(":streamGenerateContent")) {
        const sse =
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hello " }] } }] })}\n\n` +
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "EU!" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 } })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      if (url.includes(":predict")) {
        return new Response(
          JSON.stringify({
            predictions: [{ bytesBase64Encoded: "iVBORw0KGgo=", prompt: "a clean diagram" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.includes(":rawPredict")) {
        return new Response(
          JSON.stringify({
            id: "msg_test_1",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Claude via Model garden" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 12, output_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Gemini platform OK" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const server = await startBridgeServer({
      config: TEST_CONFIG,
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
      // 1. Health endpoint works without auth and leaks no sensitive info.
      const healthRes = await fetch(`${server.baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthJson.status, "ok");

      // 2. Missing/invalid bearer token returns 401.
      const unauthRes = await fetch(`${server.baseUrl}/v1/models`);
      assert.equal(unauthRes.status, 401);

      const authHeader = { Authorization: `Bearer ${server.bearerToken}` };

      // 3. GET /v1/models
      const modelsRes = await fetch(`${server.baseUrl}/v1/models`, { headers: authHeader });
      assert.equal(modelsRes.status, 200);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      assert.ok(modelsJson.data.some((m) => m.id === "gemini-2.5-flash"));

      // 4. POST /v1/chat/completions (non-streaming)
      const chatRes = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          messages: [{ role: "user", content: "Ping" }],
        }),
      });
      assert.equal(chatRes.status, 200);
      const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(chatJson.choices[0]!.message.content, "Gemini platform OK");
      assert.ok(capturedCalls[0]!.url.startsWith("https://eu-aiplatform.googleapis.com/"));
      assert.equal(
        capturedCalls[0]!.headers["x-goog-api-client"],
        "gemini-platform-bridge/0.1.0 gpb-track/team-platform-qa"
      );

      // 5. POST /v1/chat/completions (streaming SSE)
      const streamRes = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          stream: true,
          messages: [{ role: "user", content: "Stream" }],
        }),
      });
      assert.equal(streamRes.status, 200);
      const sseText = await streamRes.text();
      assert.ok(sseText.includes("Hello "));
      assert.ok(sseText.includes("EU!"));
      assert.ok(sseText.includes("data: [DONE]"));

      // 6. POST /v1/responses
      const respRes = await fetch(`${server.baseUrl}/v1/responses`, {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          input: "Hello responses API",
        }),
      });
      assert.equal(respRes.status, 200);
      const respJson = (await respRes.json()) as { object: string; output_text: string };
      assert.equal(respJson.object, "response");
      assert.equal(respJson.output_text, "Gemini platform OK");

      // 7. POST /v1/images/generations (Imagen :predict)
      const imgRes = await fetch(`${server.baseUrl}/v1/images/generations`, {
        method: "POST",
        headers: { ...authHeader, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "imagen-3.0-generate-002",
          prompt: "A minimal blueprint",
          size: "1792x1024",
        }),
      });
      assert.equal(imgRes.status, 200);
      const imgJson = (await imgRes.json()) as { data: Array<{ b64_json: string }> };
      assert.equal(imgJson.data[0]!.b64_json, "iVBORw0KGgo=");

      // 8. POST /v1/messages (Anthropic Claude with 1h cache TTL + x-api-key auth)
      const antRes = await fetch(`${server.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": server.bearerToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4@20250514",
          max_tokens: 512,
          system: "System prompt",
          messages: [{ role: "user", content: "Hi" }],
        }),
      });
      assert.equal(antRes.status, 200);
      const antCall = capturedCalls[capturedCalls.length - 1]!;
      assert.ok(antCall.url.includes("/publishers/anthropic/models/claude-sonnet-4%4020250514:rawPredict"));
      assert.equal(antCall.body.anthropic_version, "vertex-2023-10-16");
      assert.equal("model" in antCall.body, false);
      const sysBlocks = antCall.body.system as Array<{ cache_control?: { ttl?: string } }>;
      assert.equal(sysBlocks[0]!.cache_control?.ttl, "1h");

      // 9. POST /v1beta/models/gemini-2.5-flash:generateContent (Gemini Developer API + x-goog-api-key)
      const gemRes = await fetch(
        `${server.baseUrl}/v1beta/models/gemini-2.5-flash:generateContent`,
        {
          method: "POST",
          headers: { "x-goog-api-key": server.bearerToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Hi Gemini" }] }],
          }),
        }
      );
      assert.equal(gemRes.status, 200);
      const gemJson = (await gemRes.json()) as {
        candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
      };
      assert.equal(gemJson.candidates[0]!.content.parts[0]!.text, "Gemini platform OK");
    } finally {
      await server.close();
    }
  });
});
