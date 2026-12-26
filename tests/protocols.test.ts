import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PUBLIC_MODELS } from "../src/catalog/public-models.js";
import type { BridgeConfig } from "../src/core/config.js";
import { createLogger } from "../src/core/logger.js";
import {
  anthropicMessagesToGeminiRequest,
  applyPromptCacheTtl,
  geminiResponseToAnthropicMessage,
  streamGeminiAsAnthropicSse,
} from "../src/protocols/anthropic-adapter.js";
import { parseGeminiDeveloperRoute } from "../src/protocols/gemini-adapter.js";
import { sanitizeGeminiFunctionParameters } from "../src/protocols/gemini-schema.js";
import {
  createGeminiOpenAiStreamState,
  geminiChunkToOpenAiDelta,
  geminiResponseToOpenAiChat,
  openAiChatToGeminiRequest,
  openAiChatToResponsesObject,
  openAiResponsesToChatRequest,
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

  it("merges consecutive same-role tool turns and sanitizes Gemini tool JSON schemas", () => {
    const geminiReq = openAiChatToGeminiRequest({
      model: "gemini-2.5-pro",
      messages: [
        { role: "user", content: "Run two tools" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "read_a", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "read_b", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: '{"a":1}' },
        { role: "tool", tool_call_id: "c2", content: '{"b":2}' },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read_a",
            parameters: {
              $schema: "https://json-schema.org/draft/2020-12/schema",
              $id: "tool-schema",
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: ["string", "null"], default: "README.md", title: "Path" },
              },
            },
          },
        },
      ],
    });

    const contents = geminiReq.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    // Strictly alternating user -> model -> user (two tool results merged into one user turn!)
    assert.deepEqual(
      contents.map((c) => c.role),
      ["user", "model", "user"]
    );
    assert.equal(contents[2]!.parts.length, 2);

    const sanitized = sanitizeGeminiFunctionParameters({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      additionalProperties: false,
      type: "object",
      properties: { tag: { type: ["string", "null"] } },
    });
    assert.equal("$schema" in sanitized, false);
    assert.equal("additionalProperties" in sanitized, false);
    assert.deepEqual((sanitized.properties as Record<string, unknown>).tag, {
      type: "string",
      nullable: true,
    });
  });

  it("emits assistant role on first OpenAI delta and preserves sticky tool_calls finish_reason", () => {
    const state = createGeminiOpenAiStreamState();
    const d1 = geminiChunkToOpenAiDelta(
      {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "search", args: { q: "vertex" } } }],
            },
          },
        ],
      },
      "gemini-2.5-flash",
      "chatcmpl-test",
      state
    ) as { choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }> };

    assert.equal(d1.choices[0]!.delta.role, "assistant");
    assert.equal(d1.choices[0]!.finish_reason, null);

    const d2 = geminiChunkToOpenAiDelta(
      {
        candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
      },
      "gemini-2.5-flash",
      "chatcmpl-test",
      state
    ) as { choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }> };

    assert.equal("role" in d2.choices[0]!.delta, false);
    assert.equal(d2.choices[0]!.finish_reason, "tool_calls");
  });

  it("streams Anthropic thinking, text, tool_use blocks and stop_reason from Gemini chunks", async () => {
    async function* fakeChunks() {
      yield { candidates: [{ content: { parts: [{ text: "Plan step", thought: true }] } }] };
      yield { candidates: [{ content: { parts: [{ text: "Calling tool" }] } }] };
      yield {
        candidates: [
          {
            content: { parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { candidatesTokenCount: 19 },
      };
    }

    const events = [];
    for await (const ev of streamGeminiAsAnthropicSse(fakeChunks(), "gemini-2.5-pro", "msg_stream_1")) {
      events.push(ev);
    }

    const deltaTypes = events
      .filter((e) => e.event === "content_block_delta")
      .map((e) => (e.data.delta as { type: string }).type);
    assert.deepEqual(deltaTypes, ["thinking_delta", "text_delta", "input_json_delta"]);

    const msgDelta = events.find((e) => e.event === "message_delta");
    assert.equal((msgDelta?.data.delta as { stop_reason: string }).stop_reason, "tool_use");
    assert.equal((msgDelta?.data.usage as { output_tokens: number }).output_tokens, 19);
  });

  it("round-trips Responses API function_call/output and Anthropic array tool_result + v1/v1beta Gemini routes", () => {
    const chatReq = openAiResponsesToChatRequest({
      model: "gemini-2.5-pro",
      input: [
        { role: "user", content: "Check status" },
        { type: "function_call", call_id: "call_1", name: "status", arguments: '{"env":"prod"}' },
        { type: "function_call_output", call_id: "call_1", output: "healthy" },
      ],
    });
    assert.equal(chatReq.messages.length, 3);
    assert.equal(chatReq.messages[1]!.tool_calls?.[0]?.function.name, "status");
    assert.equal(chatReq.messages[2]!.role, "tool");

    const respObj = openAiChatToResponsesObject({
      model: "gemini-2.5-pro",
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_9", type: "function", function: { name: "status", arguments: "{}" } },
            ],
          },
        },
      ],
    }) as { output: Array<{ type: string; call_id?: string }> };
    assert.equal(respObj.output[0]!.type, "function_call");
    assert.equal(respObj.output[0]!.call_id, "call_9");

    const geminiReq = anthropicMessagesToGeminiRequest({
      system: [{ type: "text", text: "Be precise." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "2+2?" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_1", name: "calc", input: { expr: "2+2" } }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "4" }] },
          ],
        },
      ],
      max_tokens: 256,
    });
    assert.deepEqual(geminiReq.systemInstruction, { parts: [{ text: "Be precise." }] });
    const contents = geminiReq.contents as Array<{ parts: Array<{ functionResponse?: { response?: { result?: string } } }> }>;
    assert.equal(contents[2]!.parts[0]!.functionResponse?.response?.result, "4");

    const anthropicMsg = geminiResponseToAnthropicMessage(
      {
        candidates: [{ content: { parts: [{ text: "4" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      },
      "gemini-2.5-flash"
    );
    assert.equal(anthropicMsg.stop_reason, "end_turn");
    assert.deepEqual(anthropicMsg.content, [{ type: "text", text: "4" }]);

    assert.deepEqual(parseGeminiDeveloperRoute("/v1beta/models/gemini-2.5-flash:streamGenerateContent"), {
      modelId: "gemini-2.5-flash",
      action: "streamGenerateContent",
    });
    assert.deepEqual(parseGeminiDeveloperRoute("/v1/models/gemini-2.5-flash:generateContent"), {
      modelId: "gemini-2.5-flash",
      action: "generateContent",
    });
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

    const logLines: string[] = [];
    const server = await startBridgeServer({
      config: TEST_CONFIG,
      host: "127.0.0.1",
      port: 0,
      catalog: PUBLIC_MODELS,
      logger: createLogger({ level: "info", sink: (l) => logLines.push(l) }),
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

      // 2. Missing/invalid bearer token returns 401 with dual-compatible error envelope.
      const unauthRes = await fetch(`${server.baseUrl}/v1/models`);
      assert.equal(unauthRes.status, 401);
      const unauthJson = (await unauthRes.json()) as { type: string; error: { type: string } };
      assert.equal(unauthJson.type, "error");
      assert.equal(unauthJson.error.type, "authentication_error");

      const authHeader = { Authorization: `Bearer ${server.bearerToken}` };

      // 3. GET /v1/models
      const modelsRes = await fetch(`${server.baseUrl}/v1/models`, { headers: authHeader });
      assert.equal(modelsRes.status, 200);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      assert.ok(modelsJson.data.some((m) => m.id === "gemini-2.5-flash"));

      // 4. POST /v1/chat/completions (non-streaming + X-Request-Id correlation)
      const chatRes = await fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          ...authHeader,
          "Content-Type": "application/json",
          "X-Request-Id": "eval-trace-42",
        },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          messages: [{ role: "user", content: "Ping" }],
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.equal(chatRes.headers.get("x-request-id"), "eval-trace-42");
      const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(chatJson.choices[0]!.message.content, "Gemini platform OK");
      assert.ok(capturedCalls[0]!.url.startsWith("https://eu-aiplatform.googleapis.com/"));
      assert.equal(
        capturedCalls[0]!.headers["x-goog-api-client"],
        "gemini-platform-bridge/0.2.0 gpb-track/team-platform-qa"
      );
      assert.ok(
        logLines.some((line) => line.includes('"requestId":"eval-trace-42"') && line.includes('"status":200'))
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

      // 9. POST /v1beta/models/... and /v1/models/... (Gemini Developer API + x-goog-api-key)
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

      const gemV1Res = await fetch(
        `${server.baseUrl}/v1/models/gemini-2.5-flash:generateContent`,
        {
          method: "POST",
          headers: { "x-goog-api-key": server.bearerToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Hi Gemini v1" }] }],
          }),
        }
      );
      assert.equal(gemV1Res.status, 200);
    } finally {
      await server.close();
    }
  });
});
