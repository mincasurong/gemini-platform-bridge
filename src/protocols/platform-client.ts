import { type AuthConfig, getAuthHeaders } from "../core/auth.js";
import type { BridgeConfig } from "../core/config.js";
import { redactSecrets } from "../core/dlp.js";
import { fetchWithRetry, type RetryOptions } from "../core/retry.js";
import {
  buildOpenAiMaasUrl,
  buildPublisherModelUrl,
  validatePlatformUrl,
  validateProjectId,
  validateTrackingId,
} from "../core/validation.js";
import type { CatalogModel } from "../catalog/public-models.js";

export const PACKAGE_VERSION = "0.1.1";

export class UpstreamApiError extends Error {
  readonly status: number;
  readonly upstreamBody: string;

  constructor(status: number, upstreamBody: string) {
    const safeBody = redactSecrets(upstreamBody);
    super(`Gemini platform API error (HTTP ${status}): ${safeBody}`);
    this.name = "UpstreamApiError";
    this.status = status;
    this.upstreamBody = safeBody;
  }
}

export interface PlatformClientOptions {
  config: BridgeConfig;
  fetchImpl?: typeof fetch;
  authHeadersProvider?: (config: AuthConfig) => Promise<Record<string, string>>;
  retryOptions?: RetryOptions;
  packageVersion?: string;
}

export function buildAttributionHeaders(
  trackingId?: string,
  version: string = PACKAGE_VERSION
): Record<string, string> {
  const clientParts = [`gemini-platform-bridge/${version}`];
  if (trackingId) {
    const validId = validateTrackingId(trackingId);
    clientParts.push(`gpb-track/${validId}`);
  }
  return {
    "x-goog-api-client": clientParts.join(" "),
  };
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const normalized = buffer.replace(/\r\n/g, "\n");
      const frames = normalized.split("\n\n");
      buffer = frames.pop() ?? "";

      for (const frame of frames) {
        if (!frame.trim()) {
          continue;
        }
        let eventName: string | undefined;
        const dataLines: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith(":")) {
            continue;
          }
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          yield { event: eventName, data: dataLines.join("\n") };
        }
      }
    }

    const tail = buffer.replace(/\r\n/g, "\n").trim();
    if (tail) {
      let eventName: string | undefined;
      const dataLines: string[] = [];
      for (const line of tail.split("\n")) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        yield { event: eventName, data: dataLines.join("\n") };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class PlatformClient {
  readonly config: BridgeConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly authHeadersProvider: (config: AuthConfig) => Promise<Record<string, string>>;
  private readonly retryOptions: RetryOptions;
  private readonly packageVersion: string;

  constructor(options: PlatformClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authHeadersProvider = options.authHeadersProvider ?? getAuthHeaders;
    this.retryOptions = options.retryOptions ?? {};
    this.packageVersion = options.packageVersion ?? PACKAGE_VERSION;
  }

  private requireProjectId(): string {
    if (!this.config.projectId) {
      throw new Error(
        "Missing GCP projectId. Set GOOGLE_CLOUD_PROJECT, pass --project, or run `gpb setup` / `/gcp-setup`."
      );
    }
    return validateProjectId(this.config.projectId);
  }

  private async request(
    url: string,
    body: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    const validatedUrl = validatePlatformUrl(url).toString();
    const authHeaders = await this.authHeadersProvider({
      authMode: this.config.authMode,
      impersonateServiceAccount: this.config.impersonateServiceAccount,
      saKeyPath: this.config.saKeyPath,
      projectId: this.config.projectId,
    });
    const attributionHeaders = buildAttributionHeaders(
      this.config.trackingId,
      this.packageVersion
    );

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...attributionHeaders,
      ...authHeaders,
    };

    const payload = JSON.stringify(body);
    const response = await fetchWithRetry(
      () =>
        this.fetchImpl(validatedUrl, {
          method: "POST",
          headers,
          body: payload,
          signal,
        }),
      {
        ...this.retryOptions,
        signal,
      }
    );

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new UpstreamApiError(response.status, text);
    }

    return response;
  }

  async generateContent(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const url = buildPublisherModelUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      publisher: model.publisher,
      modelId: model.id,
      action: "generateContent",
      apiVersion: "v1",
    });
    const res = await this.request(url, body, signal);
    return (await res.json()) as Record<string, unknown>;
  }

  async streamGenerateContentResponse(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    const url = buildPublisherModelUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      publisher: model.publisher,
      modelId: model.id,
      action: "streamGenerateContent",
      apiVersion: "v1",
      query: { alt: "sse" },
    });
    return this.request(url, body, signal);
  }

  async *streamGenerateContent(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>> {
    const res = await this.streamGenerateContentResponse(model, body, signal);
    if (!res.body) {
      return;
    }
    for await (const frame of parseSseStream(res.body)) {
      if (!frame.data || frame.data === "[DONE]") {
        continue;
      }
      yield JSON.parse(frame.data) as Record<string, unknown>;
    }
  }

  async anthropicRawPredict(
    model: CatalogModel,
    body: Record<string, unknown>,
    stream: boolean,
    signal?: AbortSignal
  ): Promise<Response> {
    const url = buildPublisherModelUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      publisher: model.publisher,
      modelId: model.id,
      action: stream ? "streamRawPredict" : "rawPredict",
      apiVersion: "v1",
    });

    // Gemini platform Anthropic publisher requires anthropic_version in the JSON body and forbids "model".
    const { model: _omitted, ...rest } = body;
    const platformBody: Record<string, unknown> = {
      anthropic_version: "vertex-2023-10-16",
      ...rest,
      stream,
    };

    return this.request(url, platformBody, signal);
  }

  async openAiMaasChat(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response> {
    const url = buildOpenAiMaasUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      path: "chat/completions",
    });
    return this.request(url, body, signal);
  }

  async predictImagen(
    model: CatalogModel,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const url = buildPublisherModelUrl({
      projectId: this.requireProjectId(),
      location: this.config.location,
      publisher: model.publisher,
      modelId: model.id,
      action: "predict",
      apiVersion: "v1",
    });
    const res = await this.request(url, body, signal);
    return (await res.json()) as Record<string, unknown>;
  }
}
