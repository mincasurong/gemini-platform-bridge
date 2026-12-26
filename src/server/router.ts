import crypto from "node:crypto";
import http from "node:http";
import { type CatalogModel, getMergedCatalog, resolveModel } from "../catalog/public-models.js";
import type { BridgeConfig } from "../core/config.js";
import { formatSafeError, redactSecrets } from "../core/dlp.js";
import { createLogger, type StructuredLogger } from "../core/logger.js";
import type { UsageTelemetrySnapshot } from "../core/telemetry.js";
import { assertLoopbackHost, ValidationError } from "../core/validation.js";
import {
  anthropicMessagesToGeminiRequest,
  applyPromptCacheTtl,
  geminiResponseToAnthropicMessage,
  streamGeminiAsAnthropicSse,
} from "../protocols/anthropic-adapter.js";
import {
  parseGeminiDeveloperRoute,
  resolveGeminiDeveloperModel,
} from "../protocols/gemini-adapter.js";
import {
  buildOpenAiModelsList,
  createGeminiOpenAiStreamState,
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
const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

interface RouteContext {
  config: BridgeConfig;
  catalog: readonly CatalogModel[];
  client: PlatformClient;
  signal: AbortSignal;
  requestId: string;
}

export function resolveRequestId(req: http.IncomingMessage): string {
  const raw = req.headers["x-request-id"];
  if (typeof raw === "string" && REQUEST_ID_RE.test(raw.trim())) {
    return raw.trim();
  }
  return `req_${crypto.randomBytes(6).toString("hex")}`;
}

class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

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

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  requestId?: string
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(requestId ? { "X-Request-Id": requestId } : {}),
  });
  res.end(body);
}

function startSseResponse(
  res: http.ServerResponse,
  requestId?: string,
  contentType = "text/event-stream; charset=utf-8"
): void {
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    ...(requestId ? { "X-Request-Id": requestId } : {}),
  });
}

function writeSseEvent(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function writeSseData(res: http.ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sendSafeError(
  res: http.ServerResponse,
  err: unknown,
  requestId?: string
): number {
  let status = 500;
  if (err instanceof HttpStatusError) {
    status = err.status;
  } else if (err instanceof UpstreamApiError) {
    status = err.status;
  } else if (err instanceof ValidationError) {
    status = 400;
  } else if (
    err instanceof Error &&
    (err.name === "AuthConfigurationError" || err.name === "AuthExecutionError")
  ) {
    status = 401;
  }

  if (res.writableEnded || res.destroyed) {
    return status;
  }

  const safeMessage = formatSafeError(err);
  const errorType = err instanceof Error ? err.name : "bridge_error";
  if (res.headersSent) {
    writeSseEvent(res, "error", {
      type: "error",
      request_id: requestId,
      error: { message: safeMessage, type: errorType },
    });
    res.end();
    return status;
  }

  sendJson(
    res,
    status,
    {
      type: "error",
      request_id: requestId,
      error: {
        message: safeMessage,
        type: errorType,
      },
    },
    requestId
  );
  return status;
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
      if (value && !res.destroyed && !res.writableEnded) {
        res.write(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function proxyUpstreamResponse(
  upstream: Response,
  res: http.ServerResponse,
  stream: boolean,
  requestId?: string
): Promise<void> {
  res.writeHead(upstream.status, {
    "Content-Type":
      upstream.headers.get("content-type") ??
      (stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8"),
    "Cache-Control": stream ? "no-cache, no-transform" : "no-store",
    ...(requestId ? { "X-Request-Id": requestId } : {}),
  });
  if (upstream.body) {
    await pipeWebBodyToNode(upstream.body, res);
  }
  res.end();
}

async function handleOpenAiChatRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouteContext
): Promise<void> {
  const body = (await readJsonBody(req)) as unknown as OpenAiChatRequest;
  if (!body.model || typeof body.model !== "string") {
    throw new HttpStatusError(400, 'Missing required "model" field.');
  }

  const model = resolveModel(body.model, ctx.catalog);
  const stream = Boolean(body.stream);

  if (model.protocol === "openai-maas") {
    const upstream = await ctx.client.openAiMaasChat(
      body as unknown as Record<string, unknown>,
      ctx.signal
    );
    await proxyUpstreamResponse(upstream, res, stream, ctx.requestId);
    return;
  }

  const geminiBody = openAiChatToGeminiRequest(body);
  if (!stream) {
    const geminiRes = await ctx.client.generateContent(model, geminiBody, ctx.signal);
    sendJson(res, 200, geminiResponseToOpenAiChat(geminiRes, model.id), ctx.requestId);
    return;
  }

  const completionId = `chatcmpl-${crypto.randomUUID()}`;
  const streamState = createGeminiOpenAiStreamState();
  startSseResponse(res, ctx.requestId);

  for await (const chunk of ctx.client.streamGenerateContent(model, geminiBody, ctx.signal)) {
    const deltaObj = geminiChunkToOpenAiDelta(chunk, model.id, completionId, streamState);
    writeSseData(res, deltaObj);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

async function handleOpenAiResponsesRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouteContext
): Promise<void> {
  const body = await readJsonBody(req);
  const chatReq = openAiResponsesToChatRequest(body);
  const model = resolveModel(chatReq.model, ctx.catalog);
  const geminiBody = openAiChatToGeminiRequest(chatReq);

  if (!chatReq.stream) {
    const geminiRes = await ctx.client.generateContent(model, geminiBody, ctx.signal);
    const chatRes = geminiResponseToOpenAiChat(geminiRes, model.id);
    sendJson(res, 200, openAiChatToResponsesObject(chatRes), ctx.requestId);
    return;
  }

  const responseId = `resp_${crypto.randomUUID()}`;
  const streamState = createGeminiOpenAiStreamState();
  startSseResponse(res, ctx.requestId);

  writeSseEvent(res, "response.created", {
    type: "response.created",
    response: { id: responseId, status: "in_progress", model: model.id },
  });

  let fullText = "";
  const collectedToolCalls: Array<Record<string, unknown>> = [];
  for await (const chunk of ctx.client.streamGenerateContent(model, geminiBody, ctx.signal)) {
    const deltaObj = geminiChunkToOpenAiDelta(chunk, model.id, responseId, streamState);
    const choices = deltaObj.choices as Array<{
      delta?: { content?: string; tool_calls?: Array<Record<string, unknown>> };
    }>;
    const piece = choices[0]?.delta?.content ?? "";
    if (piece) {
      fullText += piece;
      writeSseEvent(res, "response.output_text.delta", {
        type: "response.output_text.delta",
        delta: piece,
      });
    }
    if (Array.isArray(choices[0]?.delta?.tool_calls)) {
      collectedToolCalls.push(...choices[0].delta.tool_calls);
    }
  }

  const completed = openAiChatToResponsesObject(
    {
      model: model.id,
      choices: [
        {
          message: {
            role: "assistant",
            content: fullText,
            ...(collectedToolCalls.length > 0 ? { tool_calls: collectedToolCalls } : {}),
          },
        },
      ],
    },
    responseId
  );
  writeSseEvent(res, "response.completed", {
    type: "response.completed",
    response: completed,
  });
  res.end();
}

async function handleAnthropicMessagesRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouteContext
): Promise<void> {
  const body = await readJsonBody(req);
  const rawModel = typeof body.model === "string" ? body.model : "";
  if (!rawModel) {
    throw new HttpStatusError(400, 'Missing required "model" field.');
  }

  const model = resolveModel(rawModel, ctx.catalog);
  const stream = Boolean(body.stream);
  const cachedBody = applyPromptCacheTtl(body, ctx.config.promptCacheTtl);

  if (model.protocol === "anthropic") {
    const upstream = await ctx.client.anthropicRawPredict(model, cachedBody, stream, ctx.signal);
    await proxyUpstreamResponse(upstream, res, stream, ctx.requestId);
    return;
  }

  const geminiBody = anthropicMessagesToGeminiRequest(cachedBody);
  if (!stream) {
    const geminiRes = await ctx.client.generateContent(model, geminiBody, ctx.signal);
    sendJson(res, 200, geminiResponseToAnthropicMessage(geminiRes, model.id), ctx.requestId);
    return;
  }

  startSseResponse(res, ctx.requestId);
  const chunks = ctx.client.streamGenerateContent(model, geminiBody, ctx.signal);
  for await (const sseEvent of streamGeminiAsAnthropicSse(chunks, model.id)) {
    writeSseEvent(res, sseEvent.event, sseEvent.data);
  }
  res.end();
}

async function handleGeminiDeveloperRoute(
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouteContext
): Promise<void> {
  const parsedRoute = parseGeminiDeveloperRoute(pathname);
  if (!parsedRoute) {
    throw new HttpStatusError(404, `Unsupported Gemini Developer API route: ${pathname}`);
  }
  const model = resolveGeminiDeveloperModel(parsedRoute.modelId, ctx.catalog);
  const body = await readJsonBody(req);

  if (parsedRoute.action === "generateContent") {
    const geminiRes = await ctx.client.generateContent(model, body, ctx.signal);
    sendJson(res, 200, geminiRes, ctx.requestId);
    return;
  }

  const upstream = await ctx.client.streamGenerateContentResponse(model, body, ctx.signal);
  await proxyUpstreamResponse(upstream, res, true, ctx.requestId);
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
  logger?: StructuredLogger;
}

export interface RunningBridgeServer {
  host: "127.0.0.1";
  port: number;
  baseUrl: string;
  bearerToken: string;
  server: http.Server;
  getCatalog(): readonly CatalogModel[];
  setCatalog(catalog: readonly CatalogModel[]): void;
  getUsageSnapshot(): UsageTelemetrySnapshot;
  close(): Promise<void>;
}

export function createBridgeRequestHandler(options: {
  config: BridgeConfig;
  bearerToken: string;
  catalog?: readonly CatalogModel[];
  getCatalog?: () => readonly CatalogModel[];
  client: PlatformClient;
  logger?: StructuredLogger;
}): http.RequestListener {
  const { config, bearerToken, client } = options;
  const resolveCatalog = options.getCatalog ?? (() => options.catalog ?? []);
  const logger = options.logger ?? createLogger({ level: "silent" });

  return async (req, res) => {
    const startedAt = Date.now();
    const requestId = resolveRequestId(req);
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, { status: "ok", service: "gemini-platform-bridge" }, requestId);
        return;
      }

      if (!verifyBearerTokenConstantTime(extractPresentedToken(req), bearerToken)) {
        sendJson(
          res,
          401,
          {
            type: "error",
            request_id: requestId,
            error: {
              message: "Unauthorized: missing or invalid session bearer token.",
              type: "authentication_error",
            },
          },
          requestId
        );
        logger.info("request.unauthorized", {
          requestId,
          method,
          path: pathname,
          status: 401,
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      const catalog = resolveCatalog();
      const routeCtx: RouteContext = {
        config,
        catalog,
        client,
        signal: controller.signal,
        requestId,
      };

      if (method === "GET" && pathname === "/v1/models") {
        sendJson(res, 200, buildOpenAiModelsList(catalog), requestId);
      } else if (method === "GET" && pathname === "/v1/usage") {
        sendJson(res, 200, client.telemetry.getSnapshot(), requestId);
      } else if (method === "POST" && pathname === "/v1/chat/completions") {
        await handleOpenAiChatRoute(req, res, routeCtx);
      } else if (method === "POST" && pathname === "/v1/responses") {
        await handleOpenAiResponsesRoute(req, res, routeCtx);
      } else if (method === "POST" && pathname === "/v1/images/generations") {
        const body = await readJsonBody(req);
        const result = await handleOpenAiImageGeneration(body, client, catalog, controller.signal);
        sendJson(res, 200, result, requestId);
      } else if (method === "POST" && pathname === "/v1/messages") {
        await handleAnthropicMessagesRoute(req, res, routeCtx);
      } else if (
        method === "POST" &&
        (pathname.startsWith("/v1beta/models/") || pathname.startsWith("/v1/models/"))
      ) {
        await handleGeminiDeveloperRoute(pathname, req, res, routeCtx);
      } else {
        sendJson(
          res,
          404,
          {
            type: "error",
            request_id: requestId,
            error: {
              message: redactSecrets(`Route not found: ${method} ${pathname}`),
              type: "not_found_error",
            },
          },
          requestId
        );
      }

      logger.info("request.completed", {
        requestId,
        method,
        path: pathname,
        location: config.location,
        status: res.statusCode,
        latencyMs: Date.now() - startedAt,
      });
    } catch (err) {
      const status = sendSafeError(res, err, requestId);
      logger.error("request.failed", {
        requestId,
        method,
        path: pathname,
        location: config.location,
        status,
        latencyMs: Date.now() - startedAt,
        error: formatSafeError(err),
      });
    }
  };
}

export async function startBridgeServer(
  options: RouterServerOptions
): Promise<RunningBridgeServer> {
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const requestedPort = options.port ?? options.config.port ?? 8787;
  const bearerToken = options.bearerToken ?? generateEphemeralToken();
  let currentCatalog: readonly CatalogModel[] =
    options.catalog ?? getMergedCatalog({ configDir: options.configDir });
  const logger = options.logger ?? createLogger({ level: "silent" });
  const client =
    options.platformClient ??
    new PlatformClient({
      config: options.config,
      catalog: currentCatalog,
      ...options.platformClientOptions,
    });

  const server = http.createServer(
    createBridgeRequestHandler({
      config: options.config,
      bearerToken,
      getCatalog: () => currentCatalog,
      client,
      logger,
    })
  );
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.requestTimeout = 300_000;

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
    getCatalog(): readonly CatalogModel[] {
      return currentCatalog;
    },
    setCatalog(next: readonly CatalogModel[]): void {
      currentCatalog = next;
    },
    getUsageSnapshot(): UsageTelemetrySnapshot {
      return client.telemetry.getSnapshot();
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
