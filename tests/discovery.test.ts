import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  discoverPlatformModels,
  parsePublisherModelResource,
} from "../src/catalog/discovery.js";
import { mergeCatalogLayers, PUBLIC_MODELS } from "../src/catalog/public-models.js";
import type { BridgeConfig } from "../src/core/config.js";
import { buildPublisherModelsListUrl } from "../src/core/validation.js";
import {
  createGeminiPlatformPiExtension,
  type PiExtensionAPI,
} from "../src/harnesses/pi-extension.js";

const TEST_CONFIG: BridgeConfig = {
  projectId: "your-gcp-project-id",
  location: "eu",
  authMode: "adc",
  promptCacheTtl: "5m",
  trackingId: "team-discovery-test",
  port: 8787,
};

describe("live Model garden publisher discovery", () => {
  it("builds validated Model garden discovery URLs across global, eu, and regional hosts", () => {
    assert.equal(
      buildPublisherModelsListUrl({ location: "global", publisher: "google", pageSize: 50 }),
      "https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=50"
    );
    assert.equal(
      buildPublisherModelsListUrl({
        location: "eu",
        publisher: "anthropic",
        pageSize: 100,
        pageToken: "tok_2",
      }),
      "https://eu-aiplatform.googleapis.com/v1beta1/publishers/anthropic/models?pageSize=100&pageToken=tok_2"
    );
  });

  it("parses publisher resources, appends Anthropic versionId, and filters embedding/utility models", () => {
    const gem = parsePublisherModelResource(
      { name: "publishers/google/models/gemini-2.5-flash", versionId: "default", launchStage: "GA" },
      "google"
    );
    assert.equal(gem?.id, "gemini-2.5-flash");
    assert.equal(gem?.protocol, "gemini");
    assert.equal(gem?.source, "discovered");

    const claude = parsePublisherModelResource(
      {
        name: "publishers/anthropic/models/claude-sonnet-4",
        versionId: "20250514",
        launchStage: "GA",
      },
      "anthropic"
    );
    assert.equal(claude?.id, "claude-sonnet-4@20250514");
    assert.equal(claude?.protocol, "anthropic");

    const embedding = parsePublisherModelResource(
      { name: "publishers/google/models/text-embedding-005", launchStage: "GA" },
      "google"
    );
    assert.equal(embedding, undefined);
  });

  it("paginates discovery and merges layers with user-local > public-ga > discovered precedence", async () => {
    const urls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/publishers/google/models") && !url.includes("pageToken=")) {
        return new Response(
          JSON.stringify({
            publisherModels: [
              { name: "publishers/google/models/gemini-2.5-flash", launchStage: "GA" },
            ],
            nextPageToken: "page2",
          }),
          { status: 200 }
        );
      }
      if (url.includes("pageToken=page2")) {
        return new Response(
          JSON.stringify({
            publisherModels: [
              { name: "publishers/google/models/imagen-3.0-generate-002", launchStage: "GA" },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          publisherModels: [
            {
              name: "publishers/anthropic/models/claude-sonnet-4",
              versionId: "20250514",
              launchStage: "GA",
            },
          ],
        }),
        { status: 200 }
      );
    };

    const discovered = await discoverPlatformModels({
      config: TEST_CONFIG,
      publishers: ["google", "anthropic"],
      fetchImpl: mockFetch,
      authHeadersProvider: async () => ({
        Authorization: "Bearer synthetic-test-token",
        "x-goog-user-project": "your-gcp-project-id",
      }),
    });

    assert.equal(urls.length, 3);
    assert.equal(discovered.length, 3);

    const merged = mergeCatalogLayers({
      publicModels: PUBLIC_MODELS,
      discoveredModels: discovered,
      userModels: [
        {
          id: "gemini-2.5-flash",
          name: "User Override Flash",
          publisher: "google",
          protocol: "gemini",
        },
      ],
    });
    const flash = merged.find((m) => m.id === "gemini-2.5-flash");
    assert.equal(flash?.source, "user-local");
    assert.equal(flash?.name, "User Override Flash");
  });

  it("wires refreshModels and /gcp-setup --discover in the native Pi extension", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gpb-pi-disc-"));
    let latestProviderConfig: Record<string, unknown> | undefined;
    let setupHandler:
      | ((args: string, ctx: { ui: { notify: (m: string, l?: "info" | "warning" | "error") => void } }) => Promise<void> | void)
      | undefined;

    const mockPi: PiExtensionAPI = {
      registerProvider(_name, cfg) {
        latestProviderConfig = cfg;
      },
      registerCommand(name, spec) {
        if (name === "gcp-setup") {
          setupHandler = spec.handler;
        }
      },
    };

    await createGeminiPlatformPiExtension(mockPi, {
      configDir: tmp,
      env: { GOOGLE_CLOUD_PROJECT: "your-gcp-project-id" },
      autoStartServer: false,
      discoverModels: async () => [
        {
          id: "org-live-model",
          name: "Org Live Model (PREVIEW)",
          publisher: "google",
          protocol: "gemini",
          modalities: ["text", "image"],
          outputModalities: ["text"],
          reasoning: true,
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          source: "discovered",
          description: "Live discovered test model.",
        },
      ],
    });

    const refreshFn = latestProviderConfig?.refreshModels as
      | (() => Promise<Array<{ id: string }>>)
      | undefined;
    assert.equal(typeof refreshFn, "function");

    const refreshed = await refreshFn!();
    assert.ok(refreshed.some((m) => m.id === "org-live-model"));

    const notes: string[] = [];
    await setupHandler!("--discover", {
      ui: {
        notify(msg) {
          notes.push(msg);
        },
      },
    });
    assert.ok(notes.some((n) => n.includes("Discovered 1 live Model garden model")));

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
