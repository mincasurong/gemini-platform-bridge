import crypto from "node:crypto";
import type { CatalogModel } from "../catalog/public-models.js";
import { resolveModel } from "../catalog/public-models.js";
import {
  appendGeminiContentTurn,
  type GeminiContentTurn,
  sanitizeGeminiFunctionParameters,
} from "./gemini-schema.js";
import type { PlatformClient } from "./platform-client.js";

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface OpenAiChatMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | Array<Record<string, unknown>> | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAiToolCall[];
}

export interface OpenAiChatRequest {
  model: string;
  messages: OpenAiChatMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[];
  stream?: boolean;
  tools?: Array<{
    type: "function";
    function: { name: string; description?: string; parameters?: Record<string, unknown> };
  }>;
  tool_choice?: string | { type: "function"; function: { name: string } };
  response_format?: { type: string; json_schema?: { schema?: Record<string, unknown> } };
  reasoning_effort?: "low" | "medium" | "high";
}

export interface GeminiOpenAiStreamState {
  toolIndex: number;
  sawToolCall: boolean;
  sentRole: boolean;
}

export function createGeminiOpenAiStreamState(): GeminiOpenAiStreamState {
  return {
    toolIndex: 0,
    sawToolCall: false,
    sentRole: false,
  };
}

function extractTextFromContent(content: OpenAiChatMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function convertContentPartsToGemini(
  content: OpenAiChatMessage["content"]
): Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return content ? [{ text: content }] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }

  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      parts.push({ text: part.text });
    } else if (part.type === "image_url" && typeof part.image_url === "object" && part.image_url) {
      const url = (part.image_url as { url?: unknown }).url;
      if (typeof url === "string") {
        const dataMatch = /^data:([^;]+);base64,(.+)$/s.exec(url);
        if (dataMatch) {
          parts.push({
            inlineData: {
              mimeType: dataMatch[1],
              data: dataMatch[2],
            },
          });
        } else {
          parts.push({
            fileData: {
              mimeType: "image/jpeg",
              fileUri: url,
            },
          });
        }
      }
    }
  }
  return parts;
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}

export function openAiChatToGeminiRequest(req: OpenAiChatRequest): Record<string, unknown> {
  const systemTexts: string[] = [];
  const contents: GeminiContentTurn[] = [];
  const toolCallNameById = new Map<string, string>();

  for (const msg of req.messages ?? []) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = extractTextFromContent(msg.content);
      if (text) {
        systemTexts.push(text);
      }
      continue;
    }

    if (msg.role === "user") {
      appendGeminiContentTurn(contents, "user", convertContentPartsToGemini(msg.content));
      continue;
    }

    if (msg.role === "assistant") {
      const parts = convertContentPartsToGemini(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          toolCallNameById.set(tc.id, tc.function.name);
          parts.push({
            functionCall: {
              name: tc.function.name,
              args: safeJsonParseObject(tc.function.arguments),
            },
          });
        }
      }
      appendGeminiContentTurn(contents, "model", parts);
      continue;
    }

    if (msg.role === "tool") {
      const fnName =
        msg.name ??
        (msg.tool_call_id ? toolCallNameById.get(msg.tool_call_id) : undefined) ??
        "tool";
      const responsePayload = safeJsonParseObject(extractTextFromContent(msg.content));
      appendGeminiContentTurn(contents, "user", [
        {
          functionResponse: {
            name: fnName,
            response: responsePayload,
          },
        },
      ]);
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof req.temperature === "number") {
    generationConfig.temperature = req.temperature;
  }
  if (typeof req.top_p === "number") {
    generationConfig.topP = req.top_p;
  }
  const maxTokens = req.max_completion_tokens ?? req.max_tokens;
  if (typeof maxTokens === "number") {
    generationConfig.maxOutputTokens = maxTokens;
  }
  if (req.stop) {
    generationConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  }
  if (req.response_format?.type === "json_object") {
    generationConfig.responseMimeType = "application/json";
  } else if (req.response_format?.type === "json_schema" && req.response_format.json_schema?.schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = sanitizeGeminiFunctionParameters(
      req.response_format.json_schema.schema
    );
  }
  if (req.reasoning_effort) {
    const budgetMap = { low: 1024, medium: 8192, high: 24576 } as const;
    generationConfig.thinkingConfig = {
      thinkingBudget: budgetMap[req.reasoning_effort],
      includeThoughts: true,
    };
  }

  const geminiReq: Record<string, unknown> = { contents };
  if (systemTexts.length > 0) {
    geminiReq.systemInstruction = {
      parts: [{ text: systemTexts.join("\n\n") }],
    };
  }
  if (Object.keys(generationConfig).length > 0) {
    geminiReq.generationConfig = generationConfig;
  }

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    geminiReq.tools = [
      {
        functionDeclarations: req.tools
          .filter((t) => t.type === "function")
          .map((t) => ({
            name: t.function.name,
            description: t.function.description ?? "",
            parameters: sanitizeGeminiFunctionParameters(t.function.parameters),
          })),
      },
    ];

    if (req.tool_choice === "none") {
      geminiReq.toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else if (req.tool_choice === "required") {
      geminiReq.toolConfig = { functionCallingConfig: { mode: "ANY" } };
    } else if (
      typeof req.tool_choice === "object" &&
      req.tool_choice?.type === "function" &&
      req.tool_choice.function?.name
    ) {
      geminiReq.toolConfig = {
        functionCallingConfig: {
          mode: "ANY",
          allowedFunctionNames: [req.tool_choice.function.name],
        },
      };
    }
  }

  return geminiReq;
}

function mapGeminiFinishReason(
  reason: unknown,
  hasToolCalls: boolean
): "stop" | "length" | "content_filter" | "tool_calls" | null {
  if (!reason) {
    return null;
  }
  if (hasToolCalls) {
    return "tool_calls";
  }
  if (reason === "STOP") return "stop";
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "RECITATION" || reason === "BLOCKLIST") {
    return "content_filter";
  }
  return "stop";
}

function extractUsage(geminiRes: Record<string, unknown>): Record<string, unknown> | undefined {
  const usage = geminiRes.usageMetadata as Record<string, unknown> | undefined;
  if (!usage) {
    return undefined;
  }
  const promptTokens = Number(usage.promptTokenCount ?? 0);
  const completionTokens = Number(usage.candidatesTokenCount ?? 0);
  const totalTokens = Number(usage.totalTokenCount ?? promptTokens + completionTokens);
  const cachedTokens = Number(usage.cachedContentTokenCount ?? 0);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(cachedTokens > 0
      ? { prompt_tokens_details: { cached_tokens: cachedTokens } }
      : {}),
  };
}

export function geminiResponseToOpenAiChat(
  geminiRes: Record<string, unknown>,
  modelId: string,
  completionId: string = `chatcmpl-${crypto.randomUUID()}`
): Record<string, unknown> {
  const candidates = Array.isArray(geminiRes.candidates)
    ? (geminiRes.candidates as Array<Record<string, unknown>>)
    : [];
  const first = candidates[0] ?? {};
  const contentObj = (first.content as Record<string, unknown> | undefined) ?? {};
  const parts = Array.isArray(contentObj.parts)
    ? (contentObj.parts as Array<Record<string, unknown>>)
    : [];

  let text = "";
  let reasoning = "";
  const toolCalls: OpenAiToolCall[] = [];

  for (const part of parts) {
    if (typeof part.text === "string") {
      if (part.thought === true) {
        reasoning += part.text;
      } else {
        text += part.text;
      }
    } else if (part.functionCall && typeof part.functionCall === "object") {
      const fc = part.functionCall as { name?: string; args?: unknown };
      toolCalls.push({
        id: `call_${crypto.randomBytes(8).toString("hex")}`,
        type: "function",
        function: {
          name: fc.name ?? "tool",
          arguments: JSON.stringify(fc.args ?? {}),
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: "assistant",
    content: text || (toolCalls.length > 0 ? null : ""),
  };
  if (reasoning) {
    message.reasoning_content = reasoning;
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const usage = extractUsage(geminiRes);
  return {
    id: completionId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapGeminiFinishReason(first.finishReason ?? "STOP", toolCalls.length > 0) ?? "stop",
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

export function geminiChunkToOpenAiDelta(
  chunk: Record<string, unknown>,
  modelId: string,
  completionId: string,
  state: GeminiOpenAiStreamState
): Record<string, unknown> {
  const candidates = Array.isArray(chunk.candidates)
    ? (chunk.candidates as Array<Record<string, unknown>>)
    : [];
  const first = candidates[0] ?? {};
  const contentObj = (first.content as Record<string, unknown> | undefined) ?? {};
  const parts = Array.isArray(contentObj.parts)
    ? (contentObj.parts as Array<Record<string, unknown>>)
    : [];

  let text = "";
  let reasoning = "";
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const part of parts) {
    if (typeof part.text === "string") {
      if (part.thought === true) {
        reasoning += part.text;
      } else {
        text += part.text;
      }
    } else if (part.functionCall && typeof part.functionCall === "object") {
      const fc = part.functionCall as { name?: string; args?: unknown };
      state.sawToolCall = true;
      toolCalls.push({
        index: state.toolIndex++,
        id: `call_${crypto.randomBytes(8).toString("hex")}`,
        type: "function",
        function: {
          name: fc.name ?? "tool",
          arguments: JSON.stringify(fc.args ?? {}),
        },
      });
    }
  }

  const delta: Record<string, unknown> = {};
  if (!state.sentRole) {
    delta.role = "assistant";
    state.sentRole = true;
  }
  if (text) {
    delta.content = text;
  }
  if (reasoning) {
    delta.reasoning_content = reasoning;
  }
  if (toolCalls.length > 0) {
    delta.tool_calls = toolCalls;
  }

  const usage = extractUsage(chunk);
  return {
    id: completionId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: mapGeminiFinishReason(first.finishReason, state.sawToolCall),
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

export function openAiResponsesToChatRequest(
  body: Record<string, unknown>
): OpenAiChatRequest {
  const model = typeof body.model === "string" ? body.model : "gemini-2.5-flash";
  const messages: OpenAiChatMessage[] = [];

  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions });
  }

  const input = body.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
        continue;
      }
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (rec.type === "function_call" && typeof rec.name === "string") {
        const callId =
          typeof rec.call_id === "string"
            ? rec.call_id
            : typeof rec.id === "string"
              ? rec.id
              : `call_${crypto.randomBytes(6).toString("hex")}`;
        const argsStr =
          typeof rec.arguments === "string"
            ? rec.arguments
            : JSON.stringify(rec.arguments ?? {});
        messages.push({
          role: "assistant",
          content: null,
          tool_calls: [{ id: callId, type: "function", function: { name: rec.name, arguments: argsStr } }],
        });
        continue;
      }
      if (rec.type === "function_call_output") {
        const callId = typeof rec.call_id === "string" ? rec.call_id : undefined;
        const outputText =
          typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output ?? "");
        messages.push({
          role: "tool",
          tool_call_id: callId,
          name: typeof rec.name === "string" ? rec.name : undefined,
          content: outputText,
        });
        continue;
      }

      const role =
        rec.role === "system" || rec.role === "developer" || rec.role === "assistant"
          ? rec.role
          : "user";
      messages.push({
        role,
        content: rec.content as OpenAiChatMessage["content"],
      });
    }
  }

  const tools = Array.isArray(body.tools)
    ? (body.tools as Array<Record<string, unknown>>)
        .filter((t) => t.type === "function" && typeof t.name === "string")
        .map((t) => ({
          type: "function" as const,
          function: {
            name: String(t.name),
            description: typeof t.description === "string" ? t.description : undefined,
            parameters:
              typeof t.parameters === "object" && t.parameters !== null
                ? (t.parameters as Record<string, unknown>)
                : undefined,
          },
        }))
    : undefined;

  return {
    model,
    messages,
    temperature: typeof body.temperature === "number" ? body.temperature : undefined,
    top_p: typeof body.top_p === "number" ? body.top_p : undefined,
    max_completion_tokens:
      typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined,
    stream: Boolean(body.stream),
    tools,
  };
}

export function openAiChatToResponsesObject(
  chatRes: Record<string, unknown>,
  responseId: string = `resp_${crypto.randomUUID()}`
): Record<string, unknown> {
  const choices = Array.isArray(chatRes.choices)
    ? (chatRes.choices as Array<Record<string, unknown>>)
    : [];
  const msg = (choices[0]?.message as Record<string, unknown> | undefined) ?? {};
  const text = typeof msg.content === "string" ? msg.content : "";
  const toolCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as OpenAiToolCall[]) : [];
  const usage = chatRes.usage as Record<string, number> | undefined;

  const output: Array<Record<string, unknown>> = [];
  if (text || toolCalls.length === 0) {
    output.push({
      id: `msg_${crypto.randomBytes(8).toString("hex")}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    });
  }

  for (const tc of toolCalls) {
    output.push({
      id: `fc_${crypto.randomBytes(8).toString("hex")}`,
      type: "function_call",
      call_id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments,
      status: "completed",
    });
  }

  return {
    id: responseId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: chatRes.model,
    output,
    output_text: text,
    usage: usage
      ? {
          input_tokens: usage.prompt_tokens ?? 0,
          output_tokens: usage.completion_tokens ?? 0,
          total_tokens: usage.total_tokens ?? 0,
        }
      : undefined,
  };
}

function mapSizeToAspectRatio(size?: string): string {
  switch (size) {
    case "1792x1024":
    case "1536x1024":
      return "16:9";
    case "1024x1792":
    case "1024x1536":
      return "9:16";
    default:
      return "1:1";
  }
}

export async function handleOpenAiImageGeneration(
  body: Record<string, unknown>,
  client: PlatformClient,
  catalog: readonly CatalogModel[],
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) {
    throw new Error('Missing required "prompt" field for /v1/images/generations.');
  }

  const rawModel = typeof body.model === "string" ? body.model : "imagen-3.0-generate-002";
  const model = resolveModel(rawModel, catalog);
  const sampleCount = Math.min(4, Math.max(1, Number(body.n ?? 1) || 1));
  const aspectRatio = mapSizeToAspectRatio(typeof body.size === "string" ? body.size : undefined);

  if (model.protocol === "imagen") {
    const res = await client.predictImagen(
      model,
      {
        instances: [{ prompt }],
        parameters: {
          sampleCount,
          aspectRatio,
        },
      },
      signal
    );

    const predictions = Array.isArray(res.predictions)
      ? (res.predictions as Array<Record<string, unknown>>)
      : [];

    return {
      created: Math.floor(Date.now() / 1000),
      data: predictions
        .filter((p) => typeof p.bytesBase64Encoded === "string")
        .map((p) => ({
          b64_json: p.bytesBase64Encoded,
          ...(typeof p.prompt === "string" ? { revised_prompt: p.prompt } : {}),
        })),
    };
  }

  const geminiRes = await client.generateContent(
    model,
    {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ["IMAGE", "TEXT"],
      },
    },
    signal
  );

  const candidates = Array.isArray(geminiRes.candidates)
    ? (geminiRes.candidates as Array<Record<string, unknown>>)
    : [];
  const data: Array<Record<string, unknown>> = [];

  for (const cand of candidates) {
    const parts = ((cand.content as Record<string, unknown> | undefined)?.parts ?? []) as Array<
      Record<string, unknown>
    >;
    let revisedPrompt: string | undefined;
    for (const part of parts) {
      if (typeof part.text === "string" && !revisedPrompt) {
        revisedPrompt = part.text;
      }
      if (part.inlineData && typeof part.inlineData === "object") {
        const inline = part.inlineData as { data?: string };
        if (typeof inline.data === "string") {
          data.push({
            b64_json: inline.data,
            ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
          });
        }
      }
    }
  }

  return {
    created: Math.floor(Date.now() / 1000),
    data,
  };
}

export function buildOpenAiModelsList(catalog: readonly CatalogModel[]): Record<string, unknown> {
  return {
    object: "list",
    data: catalog.map((model) => ({
      id: model.id,
      object: "model",
      created: 1_735_689_600,
      owned_by: model.publisher,
      metadata: {
        name: model.name,
        protocol: model.protocol,
        reasoning: model.reasoning,
        context_window: model.contextWindow,
        max_output_tokens: model.maxOutputTokens,
        source: model.source,
      },
    })),
  };
}
