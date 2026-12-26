import crypto from "node:crypto";
import type { PromptCacheTtl } from "../core/validation.js";

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stripCacheControlFromBlocks(blocks: unknown): void {
  if (!Array.isArray(blocks)) {
    return;
  }
  for (const item of blocks) {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      delete (item as Record<string, unknown>).cache_control;
    }
  }
}

function updateCacheControlOnBlocks(blocks: unknown, ttl: "5m" | "1h"): boolean {
  if (!Array.isArray(blocks)) {
    return false;
  }
  let sawCacheControl = false;
  for (const item of blocks) {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (rec.cache_control && typeof rec.cache_control === "object") {
        rec.cache_control = {
          ...(rec.cache_control as Record<string, unknown>),
          type: "ephemeral",
          ttl,
        };
        sawCacheControl = true;
      }
    }
  }
  return sawCacheControl;
}

/**
 * Applies Anthropic prompt cache TTL controls ("5m" | "1h" | "off") to an Anthropic Messages payload.
 */
export function applyPromptCacheTtl(
  body: Record<string, unknown>,
  ttl: PromptCacheTtl
): Record<string, unknown> {
  const copy = cloneJson(body);

  if (ttl === "off") {
    stripCacheControlFromBlocks(copy.system);
    stripCacheControlFromBlocks(copy.tools);
    if (Array.isArray(copy.messages)) {
      for (const msg of copy.messages) {
        if (typeof msg === "object" && msg !== null) {
          stripCacheControlFromBlocks((msg as Record<string, unknown>).content);
        }
      }
    }
    return copy;
  }

  // ttl is "5m" or "1h"
  if (typeof copy.system === "string" && copy.system.trim()) {
    copy.system = [
      {
        type: "text",
        text: copy.system,
        cache_control: { type: "ephemeral", ttl },
      },
    ];
  } else if (Array.isArray(copy.system) && copy.system.length > 0) {
    const hadAny = updateCacheControlOnBlocks(copy.system, ttl);
    if (!hadAny) {
      const last = copy.system[copy.system.length - 1];
      if (typeof last === "object" && last !== null) {
        (last as Record<string, unknown>).cache_control = { type: "ephemeral", ttl };
      }
    }
  }

  if (Array.isArray(copy.tools) && copy.tools.length > 0) {
    const hadAny = updateCacheControlOnBlocks(copy.tools, ttl);
    if (!hadAny) {
      const lastTool = copy.tools[copy.tools.length - 1];
      if (typeof lastTool === "object" && lastTool !== null) {
        (lastTool as Record<string, unknown>).cache_control = { type: "ephemeral", ttl };
      }
    }
  }

  if (Array.isArray(copy.messages)) {
    for (const msg of copy.messages) {
      if (typeof msg === "object" && msg !== null) {
        updateCacheControlOnBlocks((msg as Record<string, unknown>).content, ttl);
      }
    }
  }

  return copy;
}

/**
 * Translates an Anthropic Messages API request to a Gemini generateContent request
 * when an Anthropic client (e.g., Claude Code) routes to a Gemini model.
 */
export function anthropicMessagesToGeminiRequest(
  body: Record<string, unknown>
): Record<string, unknown> {
  const systemParts: Array<{ text: string }> = [];
  if (typeof body.system === "string" && body.system.trim()) {
    systemParts.push({ text: body.system });
  } else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (
        typeof block === "object" &&
        block !== null &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        systemParts.push({ text: String((block as { text: string }).text) });
      }
    }
  }

  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];
  const toolNameById = new Map<string, string>();
  const rawMessages = Array.isArray(body.messages)
    ? (body.messages as Array<Record<string, unknown>>)
    : [];

  for (const msg of rawMessages) {
    const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
    const parts: Array<Record<string, unknown>> = [];

    if (typeof msg.content === "string") {
      parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block.type === "text" && typeof block.text === "string") {
          parts.push({ text: block.text });
        } else if (block.type === "image" && typeof block.source === "object" && block.source) {
          const src = block.source as Record<string, unknown>;
          if (src.type === "base64" && typeof src.data === "string") {
            parts.push({
              inlineData: {
                mimeType: typeof src.media_type === "string" ? src.media_type : "image/png",
                data: src.data,
              },
            });
          }
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          if (typeof block.id === "string") {
            toolNameById.set(block.id, block.name);
          }
          parts.push({
            functionCall: {
              name: block.name,
              args:
                typeof block.input === "object" && block.input !== null
                  ? block.input
                  : {},
            },
          });
        } else if (block.type === "tool_result") {
          const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const name = toolNameById.get(toolUseId) ?? "tool";
          const resultText =
            typeof block.content === "string"
              ? block.content
              : JSON.stringify(block.content ?? "");
          parts.push({
            functionResponse: {
              name,
              response: { result: resultText },
            },
          });
        }
      }
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof body.max_tokens === "number") {
    generationConfig.maxOutputTokens = body.max_tokens;
  }
  if (typeof body.temperature === "number") {
    generationConfig.temperature = body.temperature;
  }
  if (typeof body.top_p === "number") {
    generationConfig.topP = body.top_p;
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    generationConfig.stopSequences = body.stop_sequences;
  }
  if (body.thinking && typeof body.thinking === "object") {
    const t = body.thinking as Record<string, unknown>;
    if (t.type === "enabled") {
      generationConfig.thinkingConfig = {
        thinkingBudget: typeof t.budget_tokens === "number" ? t.budget_tokens : 8192,
        includeThoughts: true,
      };
    }
  }

  const geminiReq: Record<string, unknown> = { contents };
  if (systemParts.length > 0) {
    geminiReq.systemInstruction = { parts: systemParts };
  }
  if (Object.keys(generationConfig).length > 0) {
    geminiReq.generationConfig = generationConfig;
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    geminiReq.tools = [
      {
        functionDeclarations: (body.tools as Array<Record<string, unknown>>)
          .filter((t) => typeof t.name === "string")
          .map((t) => ({
            name: String(t.name),
            description: typeof t.description === "string" ? t.description : "",
            parameters:
              typeof t.input_schema === "object" && t.input_schema !== null
                ? t.input_schema
                : { type: "object", properties: {} },
          })),
      },
    ];
  }

  return geminiReq;
}

export function geminiResponseToAnthropicMessage(
  geminiRes: Record<string, unknown>,
  modelId: string,
  messageId: string = `msg_${crypto.randomBytes(12).toString("hex")}`
): Record<string, unknown> {
  const candidates = Array.isArray(geminiRes.candidates)
    ? (geminiRes.candidates as Array<Record<string, unknown>>)
    : [];
  const first = candidates[0] ?? {};
  const parts = (((first.content as Record<string, unknown> | undefined)?.parts ?? []) as Array<
    Record<string, unknown>
  >);

  const contentBlocks: Array<Record<string, unknown>> = [];
  let hasToolUse = false;

  for (const part of parts) {
    if (typeof part.text === "string") {
      if (part.thought === true) {
        contentBlocks.push({ type: "thinking", thinking: part.text });
      } else {
        contentBlocks.push({ type: "text", text: part.text });
      }
    } else if (part.functionCall && typeof part.functionCall === "object") {
      hasToolUse = true;
      const fc = part.functionCall as { name?: string; args?: unknown };
      contentBlocks.push({
        type: "tool_use",
        id: `toolu_${crypto.randomBytes(8).toString("hex")}`,
        name: fc.name ?? "tool",
        input: fc.args ?? {},
      });
    }
  }

  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: "text", text: "" });
  }

  const usage = (geminiRes.usageMetadata as Record<string, unknown> | undefined) ?? {};
  const stopReason = hasToolUse
    ? "tool_use"
    : first.finishReason === "MAX_TOKENS"
      ? "max_tokens"
      : "end_turn";

  return {
    id: messageId,
    type: "message",
    role: "assistant",
    model: modelId,
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: Number(usage.promptTokenCount ?? 0),
      output_tokens: Number(usage.candidatesTokenCount ?? 0),
      ...(Number(usage.cachedContentTokenCount ?? 0) > 0
        ? { cache_read_input_tokens: Number(usage.cachedContentTokenCount) }
        : {}),
    },
  };
}
