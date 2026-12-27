#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  anthropicMessagesToGeminiRequest,
  applyPromptCacheTtl,
  buildAttributionHeaders,
  createGeminiOpenAiStreamState,
  geminiChunkToOpenAiDelta,
  geminiResponseToOpenAiChat,
  openAiChatToGeminiRequest,
  openAiChatToResponsesObject,
  openAiResponsesToChatRequest,
  PUBLIC_MODELS,
  sanitizeGeminiFunctionParameters,
  startBridgeServer,
  streamGeminiAsAnthropicSse,
  UsageTelemetryTracker,
} from "../dist/index.js";

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    samples: sorted.length,
    minMs: Number(sorted[0].toFixed(4)),
    p50Ms: Number(percentile(sorted, 50).toFixed(4)),
    p95Ms: Number(percentile(sorted, 95).toFixed(4)),
    p99Ms: Number(percentile(sorted, 99).toFixed(4)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(4)),
    meanMs: Number((sum / sorted.length).toFixed(4)),
  };
}

function parseSseFrames(rawSse) {
  const frames = [];
  for (const block of rawSse.replace(/\r\n/g, "\n").split("\n\n")) {
    if (!block.trim()) continue;
    let event;
    const dataLines = [];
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

const SAMPLE_TOOL = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read a file from the local workspace",
    parameters: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Relative file path" },
        offset: { type: ["integer", "null"], default: 1 },
      },
      required: ["path"],
    },
  },
};

const SAMPLE_GEMINI_RESPONSE = {
  candidates: [
    {
      content: {
        role: "model",
        parts: [
          { text: "Inspecting workspace configuration first.", thought: true },
          { text: "I will read package.json." },
          { functionCall: { name: "read_file", args: { path: "package.json", offset: 1 } } },
        ],
      },
      finishReason: "STOP",
    },
  ],
  usageMetadata: {
    promptTokenCount: 256,
    candidatesTokenCount: 42,
    totalTokenCount: 298,
    cachedContentTokenCount: 128,
  },
};

function makeToolStreamSse() {
  const chunks = [
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ text: "Planning tool call...", thought: true }],
          },
        },
      ],
    },
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ text: "Checking file now." }],
          },
        },
      ],
    },
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { functionCall: { name: "read_file", args: { path: "README.md", offset: 1 } } },
            ],
          },
        },
      ],
    },
    {
      candidates: [
        {
          content: { role: "model", parts: [] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 300,
        candidatesTokenCount: 36,
        totalTokenCount: 336,
      },
    },
  ];
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
}

export async function runTranslationMicrobenchmarks(iterations = 1000) {
  const openAiReq = {
    model: "gemini-2.5-flash",
    reasoning_effort: "medium",
    messages: [
      { role: "system", content: "You are a concise software engineering assistant." },
      { role: "user", content: "Read package.json and check scripts." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
          { id: "c2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: '{"ok":true}' },
      { role: "tool", tool_call_id: "c2", content: '{"ok":true}' },
    ],
    tools: [SAMPLE_TOOL],
  };

  const responsesReq = {
    model: "gemini-2.5-flash",
    instructions: "Be direct.",
    input: [
      { role: "user", content: "Inspect package.json." },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' },
      { type: "function_call_output", call_id: "call_1", output: '{"ok":true}' },
    ],
    tools: [{ type: "function", name: "read_file", parameters: SAMPLE_TOOL.function.parameters }],
  };

  const anthropicReq = {
    model: "gemini-2.5-flash",
    max_tokens: 1024,
    system: "Follow security rules.",
    tools: [{ name: "read_file", input_schema: SAMPLE_TOOL.function.parameters }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Read package.json." }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.ts" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_1", content: [{ type: "text", text: "ok" }] }],
      },
    ],
  };

  const rawChunks = [
    { candidates: [{ content: { parts: [{ text: "Plan", thought: true }] } }] },
    { candidates: [{ content: { parts: [{ text: "Answer" }] } }] },
    { candidates: [{ content: { parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }] }, finishReason: "STOP" }], usageMetadata: { candidatesTokenCount: 15 } },
  ];

  // Warmup JIT
  for (let i = 0; i < 100; i += 1) {
    openAiChatToGeminiRequest(openAiReq);
    geminiResponseToOpenAiChat(SAMPLE_GEMINI_RESPONSE, "gemini-2.5-flash");
    openAiChatToResponsesObject(geminiResponseToOpenAiChat(SAMPLE_GEMINI_RESPONSE, "gemini-2.5-flash"));
    anthropicMessagesToGeminiRequest(applyPromptCacheTtl(anthropicReq, "1h"));
    sanitizeGeminiFunctionParameters(SAMPLE_TOOL.function.parameters);
    buildAttributionHeaders("bench-track");
  }

  const benchSync = (fn) => {
    const samples = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    return summarize(samples);
  };

  const openAiRoundTrip = benchSync(() => {
    openAiChatToGeminiRequest(openAiReq);
    geminiResponseToOpenAiChat(SAMPLE_GEMINI_RESPONSE, "gemini-2.5-flash");
  });

  const openAiStreamDelta = benchSync(() => {
    const state = createGeminiOpenAiStreamState();
    for (const chunk of rawChunks) {
      geminiChunkToOpenAiDelta(chunk, "gemini-2.5-flash", "chatcmpl-bench", state);
    }
  });

  const responsesRoundTrip = benchSync(() => {
    const chatReq = openAiResponsesToChatRequest(responsesReq);
    openAiChatToGeminiRequest(chatReq);
    const chatRes = geminiResponseToOpenAiChat(SAMPLE_GEMINI_RESPONSE, "gemini-2.5-flash");
    openAiChatToResponsesObject(chatRes);
  });

  const anthropicToGemini = benchSync(() => {
    const cached = applyPromptCacheTtl(anthropicReq, "1h");
    anthropicMessagesToGeminiRequest(cached);
  });

  const anthropicStreamSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    async function* gen() {
      for (const c of rawChunks) yield c;
    }
    for await (const _ev of streamGeminiAsAnthropicSse(gen(), "gemini-2.5-flash", "msg_bench")) {
      // consume
    }
    anthropicStreamSamples.push(performance.now() - t0);
  }

  return {
    openAiRoundTrip,
    openAiStreamDelta,
    responsesRoundTrip,
    anthropicToGemini,
    anthropicStreamSse: summarize(anthropicStreamSamples),
  };
}

export async function runLoopbackConformanceAndBenchmark(loopIterations = 40) {
  const sseBody = makeToolStreamSse();
  const mockFetch = async (input) => {
    const url = String(input);
    if (url.includes(":streamGenerateContent")) {
      return new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(SAMPLE_GEMINI_RESPONSE), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const server = await startBridgeServer({
    config: {
      projectId: "your-gcp-project-id",
      location: "global",
      authMode: "adc",
      promptCacheTtl: "5m",
      geminiContextCache: false,
      port: 0,
    },
    host: "127.0.0.1",
    port: 0,
    catalog: PUBLIC_MODELS,
    platformClientOptions: {
      fetchImpl: mockFetch,
      authHeadersProvider: async () => ({
        Authorization: "Bearer synthetic-bench-token",
        "x-goog-user-project": "your-gcp-project-id",
      }),
    },
  });

  try {
    const authJson = {
      Authorization: `Bearer ${server.bearerToken}`,
      "Content-Type": "application/json",
    };

    const conformance = {};
    const loopbackOverhead = {};

    const measureHttp = async (name, reqFactory, verify) => {
      // Warmup
      for (let i = 0; i < 5; i += 1) {
        const res = await reqFactory();
        await res.text();
      }
      const samples = [];
      let lastText = "";
      let lastStatus = 0;
      for (let i = 0; i < loopIterations; i += 1) {
        const t0 = performance.now();
        const res = await reqFactory();
        lastText = await res.text();
        lastStatus = res.status;
        samples.push(performance.now() - t0);
      }
      loopbackOverhead[name] = summarize(samples);
      conformance[name] = { status: lastStatus, ...verify(lastStatus, lastText) };
    };

    // 1. OpenAI /v1/chat/completions (streaming SSE tool call)
    await measureHttp(
      "openai_chat_stream",
      () =>
        fetch(`${server.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: authJson,
          body: JSON.stringify({
            model: "gemini-2.5-flash",
            stream: true,
            messages: [{ role: "user", content: "Read README.md" }],
            tools: [SAMPLE_TOOL],
          }),
        }),
      (status, raw) => {
        const frames = parseSseFrames(raw);
        const done = frames.some((f) => f.data === "[DONE]");
        const jsonChunks = frames
          .filter((f) => f.data !== "[DONE]")
          .map((f) => JSON.parse(f.data));
        const hasRole = jsonChunks[0]?.choices?.[0]?.delta?.role === "assistant";
        const hasToolCall = jsonChunks.some(
          (c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "read_file"
        );
        const stickyFinish = jsonChunks.some(
          (c) => c.choices?.[0]?.finish_reason === "tool_calls"
        );
        const hasThought = jsonChunks.some(
          (c) => typeof c.choices?.[0]?.delta?.reasoning_content === "string"
        );
        return {
          pass: status === 200 && done && hasRole && hasToolCall && stickyFinish && hasThought,
          checks: { hasRole, hasThought, hasToolCall, stickyFinish, done },
        };
      }
    );

    // 2. OpenAI /v1/responses (streaming SSE tool call)
    await measureHttp(
      "openai_responses_stream",
      () =>
        fetch(`${server.baseUrl}/v1/responses`, {
          method: "POST",
          headers: authJson,
          body: JSON.stringify({
            model: "gemini-2.5-flash",
            stream: true,
            input: "Read README.md",
            tools: [{ type: "function", name: "read_file", parameters: SAMPLE_TOOL.function.parameters }],
          }),
        }),
      (status, raw) => {
        const frames = parseSseFrames(raw);
        const hasCreated = frames.some((f) => f.event === "response.created");
        const hasTextDelta = frames.some((f) => f.event === "response.output_text.delta");
        const completedFrame = frames.find((f) => f.event === "response.completed");
        const completed = completedFrame ? JSON.parse(completedFrame.data) : undefined;
        const hasFunctionCall = Boolean(
          completed?.response?.output?.some(
            (o) => o.type === "function_call" && o.name === "read_file"
          )
        );
        return {
          pass: status === 200 && hasCreated && hasTextDelta && hasFunctionCall,
          checks: { hasCreated, hasTextDelta, hasFunctionCall },
        };
      }
    );

    // 3. Anthropic /v1/messages (streaming SSE translated from Gemini)
    await measureHttp(
      "anthropic_messages_stream",
      () =>
        fetch(`${server.baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": server.bearerToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "gemini-2.5-flash",
            stream: true,
            max_tokens: 256,
            messages: [{ role: "user", content: "Read README.md" }],
            tools: [{ name: "read_file", input_schema: SAMPLE_TOOL.function.parameters }],
          }),
        }),
      (status, raw) => {
        const frames = parseSseFrames(raw);
        const hasStart = frames.some((f) => f.event === "message_start");
        const hasStop = frames.some((f) => f.event === "message_stop");
        const deltaTypes = frames
          .filter((f) => f.event === "content_block_delta")
          .map((f) => JSON.parse(f.data)?.delta?.type);
        const hasThinking = deltaTypes.includes("thinking_delta");
        const hasText = deltaTypes.includes("text_delta");
        const hasToolJson = deltaTypes.includes("input_json_delta");
        const msgDeltaFrame = frames.find((f) => f.event === "message_delta");
        const stopReason = msgDeltaFrame ? JSON.parse(msgDeltaFrame.data)?.delta?.stop_reason : undefined;
        return {
          pass:
            status === 200 &&
            hasStart &&
            hasThinking &&
            hasText &&
            hasToolJson &&
            stopReason === "tool_use" &&
            hasStop,
          checks: { hasStart, hasThinking, hasText, hasToolJson, stopReason, hasStop },
        };
      }
    );

    // 4. Gemini Developer API /v1beta/models/:model:streamGenerateContent
    await measureHttp(
      "gemini_v1beta_stream",
      () =>
        fetch(`${server.baseUrl}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { "x-goog-api-key": server.bearerToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Read README.md" }] }],
          }),
        }),
      (status, raw) => {
        const frames = parseSseFrames(raw);
        const parsed = frames.map((f) => JSON.parse(f.data));
        const hasFunctionCall = parsed.some(
          (c) => c.candidates?.[0]?.content?.parts?.some((p) => p.functionCall?.name === "read_file")
        );
        const hasFinish = parsed.some((c) => c.candidates?.[0]?.finishReason === "STOP");
        return {
          pass: status === 200 && hasFunctionCall && hasFinish,
          checks: { hasFunctionCall, hasFinish, frameCount: frames.length },
        };
      }
    );

    return { conformance, loopbackOverhead };
  } finally {
    await server.close();
  }
}

export function computeCachedContentsCostCurve({
  modelId = "gemini-2.5-pro",
  turns = 20,
  prefixTokens = 10_000,
  dynamicTokensPerTurn = 500,
  hitRates = [0, 0.25, 0.5, 0.75, 0.9, 0.95, 1.0],
} = {}) {
  return hitRates.map((hitRate) => {
    const tracker = new UsageTelemetryTracker();
    const cachedHits = Math.round(turns * hitRate);
    for (let t = 0; t < turns; t += 1) {
      const isHit = t < cachedHits;
      tracker.recordUsage({
        modelId,
        promptTokens: prefixTokens + dynamicTokensPerTurn,
        completionTokens: 250,
        cachedTokens: isHit ? prefixTokens : 0,
      });
    }
    const snap = tracker.getSnapshot();
    return {
      hitRatePercent: Math.round(hitRate * 100),
      cachedHits,
      turns,
      unoptimizedInputCostUsd: snap.costSavings.unoptimizedInputCostUsd,
      actualInputCostUsd: snap.costSavings.actualInputCostUsd,
      estimatedSavedUsd: snap.costSavings.estimatedSavedUsd,
      effectiveInputSavingsPercent: snap.costSavings.effectiveInputSavingsPercent,
    };
  });
}

async function main() {
  const jsonMode = process.argv.includes("--json");
  const translation = await runTranslationMicrobenchmarks(1000);
  const { conformance, loopbackOverhead } = await runLoopbackConformanceAndBenchmark(40);
  const costCurve = computeCachedContentsCostCurve();

  const allConformancePassed = Object.values(conformance).every((c) => c.pass);
  const maxTranslationP99Ms = Math.max(
    ...Object.values(translation).map((s) => s.p99Ms)
  );
  const maxTranslationP50Ms = Math.max(
    ...Object.values(translation).map((s) => s.p50Ms)
  );

  const report = {
    translationMicrobenchMs: translation,
    loopbackRoundTripMs: loopbackOverhead,
    conformance,
    cachedContentsCostCurve: costCurve,
    gates: {
      translationP50Under2ms: maxTranslationP50Ms < 2,
      translationP99Under2ms: maxTranslationP99Ms < 2,
      allConformancePassed,
    },
  };

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("gemini-platform-bridge — Wave 2 Conformance & Overhead Benchmark");
    console.log("=================================================================");
    console.log("\n1. Local Adapter Translation Overhead (1,000 iterations, ms):");
    for (const [name, s] of Object.entries(translation)) {
      console.log(`   ${name.padEnd(22)} P50=${s.p50Ms.toFixed(4)}ms  P95=${s.p95Ms.toFixed(4)}ms  P99=${s.p99Ms.toFixed(4)}ms`);
    }

    console.log("\n2. Loopback 127.0.0.1 HTTP+SSE Round-Trip (mocked upstream, 40 iterations, ms):");
    for (const [name, s] of Object.entries(loopbackOverhead)) {
      const ok = conformance[name].pass ? "PASS" : "FAIL";
      console.log(`   [${ok}] ${name.padEnd(26)} P50=${s.p50Ms.toFixed(3)}ms  P95=${s.p95Ms.toFixed(3)}ms  P99=${s.p99Ms.toFixed(3)}ms`);
    }

    console.log("\n3. cachedContents Hit-Rate Cost Curve (gemini-2.5-pro, 20 turns, 10k prefix + 500 dynamic tok/turn):");
    console.log("   HitRate   Unoptimized USD   Actual USD   Saved USD   Effective Savings");
    for (const row of costCurve) {
      console.log(
        `   ${String(row.hitRatePercent + "%").padEnd(9)} $${row.unoptimizedInputCostUsd.toFixed(4).padEnd(16)} $${row.actualInputCostUsd.toFixed(4).padEnd(11)} $${row.estimatedSavedUsd.toFixed(4).padEnd(10)} ${row.effectiveInputSavingsPercent.toFixed(1)}%`
      );
    }

    console.log("\nGates:");
    console.log(`   Translation P50 < 2ms: ${report.gates.translationP50Under2ms ? "PASS" : "FAIL"} (max=${maxTranslationP50Ms.toFixed(4)}ms)`);
    console.log(`   Translation P99 < 2ms: ${report.gates.translationP99Under2ms ? "PASS" : "FAIL"} (max=${maxTranslationP99Ms.toFixed(4)}ms)`);
    console.log(`   All SSE conformance:   ${allConformancePassed ? "PASS" : "FAIL"}`);
  }

  if (!report.gates.translationP50Under2ms || !report.gates.translationP99Under2ms || !allConformancePassed) {
    process.exitCode = 1;
  }
}

const isDirect =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirect) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
