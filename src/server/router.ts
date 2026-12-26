import crypto from "node:crypto";
import http from "node:http";
import { type CatalogModel, getMergedCatalog, resolveModel } from "../catalog/public-models.js";
import type { BridgeConfig } from "../core/config.js";
import { formatSafeError, redactSecrets } from "../core/dlp.js";
import { assertLoopbackHost, ValidationError } from "../core/validation.js";
import {
  anthropicMessagesToGeminiRequest,
  applyPromptCacheTtl,
  geminiResponseToAnthropicMessage,
} from "../protocols/anthropic-adapter.js";
import {
  parseGeminiDeveloperRoute,
  resolveGeminiDeveloperModel,
} from "../protocols/gemini-adapter.js";
import {
  buildOpenAiModelsList,
  geminiChunkToOpenAiDelta,
  geminiResponseToOpenAiChat,
  handleOpenAiImageGeneration,
  type OpenAiChatRequest,
  openAiChatToGeminiRequest,
  openAiChatToResponsesObject,
  openAiResponsesToChatRequest,
} from "../protocols/openai-adapter.js";
import {
  PlatformClient,
  type PlatformClientOptions,
  UpstreamApiError,
} from "../protocols/platform-client.js";

const MAX_BODY_BYTES = 25 * 1024 * 1024;

export function generateEphemeralToken(): string {
  return `gpb_${crypto.randomBytes(32).toString("base64url")}`;
}

export function verifyBearerTokenConstantTime(
  presented: string | undefined,
  expected: string
): boolean {
  if (!presented || !expected) {
    return false;
  }
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function extractPresentedToken(req: http.IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const anthropicKey = req.headers["x-api-key"];
  if (typeof anthropicKey === "string" && anthropicKey.trim()) {
    return anthropicKey.trim();
  }
  const geminiKey = req.headers["x-goog-api-key"];
  if (typeof geminiKey === "string" && geminiKey.trim()) {
    return geminiKey.trim();
  }
  return undefined;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpStatusError(413, `Request payload exceeds ${MAX_BODY_BYTES} bytes limit.`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpStatusError(400, "Invalid JSON request body.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpStatusError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendSafeError(res: http.ServerResponse, err: unknown): void {
  let status = 500;
  if (err instanceof HttpStatusError) {
    status = err.status;
  } else if (err instanceof UpstreamApiError) {
    status = err.status;
  } else if (err instanceof ValidationError) {
    status = 400;
  } else if (err instanceof Error && (err.name === "AuthConfigurationError" || err.name === "AuthExecutionError")) {
    status = 401;
  }

  const safeMessage = formatSafeError(err);
  if (res.headersSent) {
    // Mid-stream SSE error frame (redacted).
    res.write(`event: error\ndata: ${JSON.stringify({ error: { message: safeMessage } })}\n\n`);
    res.end();
    return;
  }

  sendJson(res, status, {
    error: {
      message: safeMessage,
      type: err instanceof Error ? err.name : "bridge_error",
    },
  });
}

async function pipeWebBodyToNode(
  webStream: ReadableStream<Uint8Array>,
  res: http.ServerResponse
): Promise<void> {
  const reader = webStream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        res.write(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export interface RouterServerOptions {
  config: BridgeConfig;
  host?: string;
  port?: number;
  bearerToken?: string;
  configDir?: string;
  catalog?: readonly CatalogModel[];
  platformClient?: PlatformClient;
  platformClientOptions?: Omit<PlatformClientOptions, "config">;
}

export interface RunningBridgeServer {
  host: "127.0.0.1";
  port: number;
  baseUrl: string;
  bearerToken: string;
  server: http.Server;
  close(): Promise<void>;
}

export function createBridgeRequestHandler(options: {
  config: BridgeConfig;
  bearerToken: string;
  catalog: readonly CatalogModel[];
  client: PlatformClient;
}): http.RequestListener {
  const { config, bearerToken, catalog, client } = options;

  return async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "gemini-platform-bridge",
        });
        return;
      }

      const presented = extractPresentedToken(req);
      if (!verifyBearerTokenConstantTime(presented, bearerToken)) {
        sendJson(res, 401, {
          error: {
            message: "Unauthorized: missing or invalid session bearer token.",
            type: "authentication_error",
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/models") {
        sendJson(res, 200, buildOpenAiModelsList(catalog));
        return;
      }

      if (method === "POST" && pathname === "/v1/chat/completions") {
        const body = (await readJsonBody(req)) as unknown as OpenAiChatRequest;
        if (!body.model || typeof body.model !== "string") {
          throw new HttpStatusError(400, 'Missing required "model" field.');
        }
        const model = resolveModel(body.model, catalog);
        const stream = Boolean(body.stream);

        if (model.protocol === "openai-maas") {
          const upstream = await client.openAiMaasChat(
            body as unknown as Record<string, unknown>,
            controller.signal
          );
          res.writeHead(upstream.status, {
            "Content-Type":
              upstream.headers.get("content-type") ??
              (stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8"),
            "Cache-Control": "no-store",
          });
          if (upstream.body) {
            await pipeWebBodyToNode(upstream.body, res);
          }
          res.end();
          return;
        }

        const geminiBody = openAiChatToGeminiRequest(body);
        if (!stream) {
          const geminiRes = await client.generateContent(model, geminiBody, controller.signal);
          sendJson(res, 200, geminiResponseToOpenAiChat(geminiRes, model.id));
          return;
        }

        const completionId = `chatcmpl-${crypto.randomUUID()}`;
        const toolIndexCounter = { value: 0 };
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        for await (const chunk of client.streamGenerateContent(
          model,
          geminiBody,
          controller.signal
        )) {
          const deltaObj = geminiChunkToOpenAiDelta(chunk, model.id, completionId, toolIndexCounter);
          res.write(`data: ${JSON.stringify(deltaObj)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (method === "POST" && pathname === "/v1/responses") {
        const body = await readJsonBody(req);
        const chatReq = openAiResponsesToChatRequest(body);
        const model = resolveModel(chatReq.model, catalog);
        const geminiBody = openAiChatToGeminiRequest(chatReq);

        if (!chatReq.stream) {
          const geminiRes = await client.generateContent(model, geminiBody, controller.signal);
          const chatRes = geminiResponseToOpenAiChat(geminiRes, model.id);
          sendJson(res, 200, openAiChatToResponsesObject(chatRes));
          return;
        }

        const responseId = `resp_${crypto.randomUUID()}`;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: responseId, status: "in_progress", model: model.id } })}\n\n`
        );

        let fullText = "";
        for await (const chunk of client.streamGenerateContent(
          model,
          geminiBody,
          controller.signal
        )) {
          const deltaObj = geminiChunkToOpenAiDelta(chunk, model.id, responseId, { value: 0 });
          const choices = deltaObj.choices as Array<{ delta?: { content?: string } }>;
          const piece = choices[0]?.delta?.content ?? "";
          if (piece) {
            fullText += piece;
            res.write(
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: piece })}\n\n`
            );
          }
        }

        const completed = openAiChatToResponsesObject(
          {
            model: model.id,
            choices: [{ message: { role: "assistant", content: fullText } }],
          },
          responseId
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`
        );
        res.end();
        return;
      }

      if (method === "POST" && pathname === "/v1/images/generations") {
        const body = await readJsonBody(req);
        const result = await handleOpenAiImageGeneration(body, client, catalog, controller.signal);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/v1/messages") {
        const body = await readJsonBody(req);
        const rawModel = typeof body.model === "string" ? body.model : "";
        if (!rawModel) {
          throw new HttpStatusError(400, 'Missing required "model" field.');
        }
        const model = resolveModel(rawModel, catalog);
        const stream = Boolean(body.stream);
        const cachedBody = applyPromptCacheTtl(body, config.promptCacheTtl);

        if (model.protocol === "anthropic") {
          const upstream = await client.anthropicRawPredict(
            model,
            cachedBody,
            stream,
            controller.signal
          );
          res.writeHead(upstream.status, {
            "Content-Type":
              upstream.headers.get("content-type") ??
              (stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8"),
            "Cache-Control": "no-store",
          });
          if (upstream.body) {
            await pipeWebBodyToNode(upstream.body, res);
          }
          res.end();
          return;
        }

        const geminiBody = anthropicMessagesToGeminiRequest(cachedBody);
        if (!stream) {
          const geminiRes = await client.generateContent(model, geminiBody, controller.signal);
          sendJson(res, 200, geminiResponseToAnthropicMessage(geminiRes, model.id));
          return;
        }

        const messageId = `msg_${crypto.randomBytes(12).toString("hex")}`;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              id: messageId,
              type: "message",
              role: "assistant",
              model: model.id,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          })}\n\n`
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          })}\n\n`
        );

        let outputTokens = 0;
        for await (const chunk of client.streamGenerateContent(
          model,
          geminiBody,
          controller.signal
        )) {
          const msg = geminiResponseToAnthropicMessage(chunk, model.id, messageId);
          const blocks = msg.content as Array<{ type: string; text?: string }>;
          for (const block of blocks) {
            if (block.type === "text" && block.text) {
              res.write(
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: block.text },
                })}\n\n`
              );
            }
          }
          const usage = msg.usage as { output_tokens?: number } | undefined;
          if (usage?.output_tokens) {
            outputTokens = usage.output_tokens;
          }
        }

        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: outputTokens },
          })}\n\n`
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }

      if (method === "POST" && pathname.startsWith("/v1beta/models/")) {
        const parsedRoute = parseGeminiDeveloperRoute(pathname);
        if (!parsedRoute) {
          throw new HttpStatusError(404, `Unsupported Gemini Developer API route: ${pathname}`);
        }
        const model = resolveGeminiDeveloperModel(parsedRoute.modelId, catalog);
        const body = await readJsonBody(req);

        if (parsedRoute.action === "generateContent") {
          const geminiRes = await client.generateContent(model, body, controller.signal);
          sendJson(res, 200, geminiRes);
          return;
        }

        const upstream = await client.streamGenerateContentResponse(
          model,
          body,
          controller.signal
        );
        res.writeHead(200, {
          "Content-Type":
            upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        if (upstream.body) {
          await pipeWebBodyToNode(upstream.body, res);
        }
        res.end();
        return;
      }

      sendJson(res, 404, {
        error: {
          message: redactSecrets(`Route not found: ${method} ${pathname}`),
          type: "not_found_error",
        },
      });
    } catch (err) {
      sendSafeError(res, err);
    }
  };
}

export async function startBridgeServer(
  options: RouterServerOptions
): Promise<RunningBridgeServer> {
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const requestedPort = options.port ?? options.config.port ?? 8787;
  const bearerToken = options.bearerToken ?? generateEphemeralToken();
  const catalog = options.catalog ?? getMergedCatalog({ configDir: options.configDir });
  const client =
    options.platformClient ??
    new PlatformClient({
      config: options.config,
      ...options.platformClientOptions,
    });

  const handler = createBridgeRequestHandler({
    config: options.config,
    bearerToken,
    catalog,
    client,
  });

  const server = http.createServer(handler);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    host,
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    bearerToken,
    server,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
