import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { getMergedCatalog, resolveModel } from "../src/catalog/public-models.js";
import { buildInitSaInstructions, parseCliArgs } from "../src/cli.js";
import { DEFAULT_CONFIG, loadConfig } from "../src/core/config.js";
import { ValidationError } from "../src/core/validation.js";
import {
  generateHarnessSetup,
  SUPPORTED_HARNESSES,
} from "../src/harnesses/config-generators.js";
import {
  createGeminiPlatformPiExtension,
  parseGcpSetupArgs,
  type PiExtensionAPI,
} from "../src/harnesses/pi-extension.js";

describe("catalog merging & user-local models.json", () => {
  it("merges ~/.gemini-platform-bridge/models.json without hardcoding custom models in the repo", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gpb-models-test-"));
    fs.writeFileSync(
      path.join(tmp, "models.json"),
      JSON.stringify({
        models: [
          {
            id: "custom-org-model",
            name: "Custom Org Model",
            publisher: "google",
            protocol: "gemini",
            reasoning: true,
          },
        ],
      })
    );

    const merged = getMergedCatalog({ configDir: tmp });
    const custom = merged.find((m) => m.id === "custom-org-model");
    assert.ok(custom);
    assert.equal(custom.source, "user-local");
    assert.equal(custom.reasoning, true);

    const dynamic = resolveModel("org-fine-tuned-v1", merged);
    assert.equal(dynamic.source, "dynamic-passthrough");
    assert.equal(dynamic.publisher, "google");

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe("harness config generators & init-sa", () => {
  it("generates setup plans for all 8 supported harnesses", () => {
    const cfg = { ...DEFAULT_CONFIG, projectId: "your-gcp-project-id" };
    for (const harness of SUPPORTED_HARNESSES) {
      const plan = generateHarnessSetup(harness, cfg);
      assert.equal(plan.harness, harness);
      assert.ok(plan.snippet.length > 20);
      assert.ok(plan.title.length > 5);
    }
  });

  it("generates least-privilege impersonation gcloud instructions and rejects non-loopback --host early", () => {
    const script = buildInitSaInstructions("your-gcp-project-id", "my-runner");
    assert.ok(script.includes("roles/aiplatform.user"));
    assert.ok(script.includes("roles/iam.serviceAccountTokenCreator"));
    assert.ok(script.includes("my-runner@your-gcp-project-id.iam.gserviceaccount.com"));

    assert.throws(() => parseCliArgs(["serve", "--host", "0.0.0.0"]), ValidationError);
    assert.equal(parseCliArgs(["serve", "--host", "127.0.0.1"]).flags.host, "127.0.0.1");
  });
});

describe("native Pi extension & /gcp-setup command", () => {
  it("registers provider + /gcp-setup + /setup-gemini-platform and persists flag overrides", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gpb-pi-test-"));
    const registeredProviders: Array<{ name: string; config: Record<string, unknown> }> = [];
    const registeredCommands = new Map<
      string,
      (args: string, ctx: { ui: { notify: (msg: string, level?: "info" | "warning" | "error") => void } }) => Promise<void> | void
    >();

    const mockPi: PiExtensionAPI = {
      registerProvider(name, config) {
        registeredProviders.push({ name, config });
      },
      registerCommand(name, spec) {
        registeredCommands.set(name, spec.handler);
      },
    };

    await createGeminiPlatformPiExtension(mockPi, {
      configDir: tmp,
      env: {},
      autoStartServer: false,
    });

    assert.equal(registeredProviders[0]?.name, "gemini-platform");
    assert.ok(registeredCommands.has("gcp-setup"));
    assert.ok(registeredCommands.has("setup-gemini-platform"));

    const notifications: Array<{ msg: string; level?: string }> = [];
    const handler = registeredCommands.get("gcp-setup")!;
    await handler(
      "--project your-gcp-project-id --location eu --auth impersonate --impersonate-sa runner@your-gcp-project-id.iam.gserviceaccount.com --cache-ttl 1h --tracking-id alpha-1",
      {
        ui: {
          notify(msg, level) {
            notifications.push({ msg, level });
          },
        },
      }
    );

    assert.equal(notifications[0]?.level, "info");
    assert.ok(notifications[0]?.msg.includes("Location:    eu"));
    assert.ok(notifications[0]?.msg.includes("Auth Mode:   impersonate"));
    assert.ok(notifications[0]?.msg.includes("Cache TTL:   1h"));
    assert.ok(notifications[0]?.msg.includes("Tracking ID: alpha-1"));

    const persisted = loadConfig({ configDir: tmp, env: {} });
    assert.equal(persisted.projectId, "your-gcp-project-id");
    assert.equal(persisted.location, "eu");
    assert.equal(persisted.authMode, "impersonate");
    assert.equal(persisted.promptCacheTtl, "1h");
    assert.equal(persisted.trackingId, "alpha-1");

    const parsedFlags = parseGcpSetupArgs("--location us --cache-ttl off --tracking-id off");
    assert.equal(parsedFlags.location, "us");
    assert.equal(parsedFlags.promptCacheTtl, "off");
    assert.equal(parsedFlags.clearTrackingId, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
