import type { BridgeConfig } from "../core/config.js";

export const SUPPORTED_HARNESSES = [
  "pi",
  "hermes",
  "opencode",
  "omo",
  "claude-code",
  "cline",
  "codex",
  "roo",
] as const;

export type HarnessName = (typeof SUPPORTED_HARNESSES)[number];

export interface HarnessSetupPlan {
  harness: HarnessName;
  title: string;
  protocol: "pi-native" | "openai" | "anthropic" | "gemini";
  summary: string;
  configPathHint: string;
  snippet: string;
  envSnippet?: string;
}

export function isSupportedHarness(value: string): value is HarnessName {
  return (SUPPORTED_HARNESSES as readonly string[]).includes(value);
}

export function generateHarnessSetup(
  harness: HarnessName,
  config: BridgeConfig,
  options: { baseUrl?: string; tokenPlaceholder?: string } = {}
): HarnessSetupPlan {
  const baseUrl = options.baseUrl ?? `http://127.0.0.1:${config.port}`;
  const token = options.tokenPlaceholder ?? "<GPB_SESSION_TOKEN>";
  const project = config.projectId ?? "your-gcp-project-id";

  switch (harness) {
    case "pi":
      return {
        harness: "pi",
        title: "Pi Coding Agent (Native Extension)",
        protocol: "pi-native",
        summary:
          "Install gemini-platform-bridge as a native Pi package and run /gcp-setup inside Pi.",
        configPathHint: "~/.pi/agent/settings.json",
        snippet: [
          "pi install npm:gemini-platform-bridge",
          "",
          "# Inside Pi, configure project, region, auth mode, cache TTL, and tracking ID:",
          `/gcp-setup --project ${project} --location ${config.location} --auth ${config.authMode} --cache-ttl ${config.promptCacheTtl}`,
        ].join("\n"),
      };

    case "claude-code":
      return {
        harness: "claude-code",
        title: "Claude Code (Anthropic Messages Router)",
        protocol: "anthropic",
        summary:
          "Point Claude Code at the local loopback Anthropic Messages router with fail-closed Gemini platform auth and prompt cache TTL.",
        configPathHint: "~/.claude/settings.json or shell environment",
        snippet: JSON.stringify(
          {
            env: {
              ANTHROPIC_BASE_URL: baseUrl,
              ANTHROPIC_AUTH_TOKEN: token,
              ANTHROPIC_MODEL: "claude-sonnet-4@20250514",
            },
          },
          null,
          2
        ),
        envSnippet: [
          `export ANTHROPIC_BASE_URL="${baseUrl}"`,
          `export ANTHROPIC_AUTH_TOKEN="${token}"`,
          `export ANTHROPIC_MODEL="claude-sonnet-4@20250514"`,
        ].join("\n"),
      };

    case "codex":
      return {
        harness: "codex",
        title: "OpenAI Codex CLI (OpenAI Responses & Chat Router)",
        protocol: "openai",
        summary:
          "Route Codex CLI requests through /v1/responses on the local Gemini platform loopback router.",
        configPathHint: "~/.codex/config.toml",
        snippet: [
          `model = "gemini-2.5-pro"`,
          `model_provider = "gemini-platform"`,
          "",
          `[model_providers.gemini-platform]`,
          `name = "Google Cloud Gemini platform (via gpb)"`,
          `base_url = "${baseUrl}/v1"`,
          `env_key = "GPB_API_KEY"`,
          `wire_api = "responses"`,
        ].join("\n"),
        envSnippet: `export GPB_API_KEY="${token}"`,
      };

    case "opencode":
      return {
        harness: "opencode",
        title: "OpenCode (OpenAI-Compatible Provider)",
        protocol: "openai",
        summary:
          "Register gemini-platform-bridge as a custom OpenAI-compatible provider in OpenCode.",
        configPathHint: "~/.config/opencode/opencode.json",
        snippet: JSON.stringify(
          {
            provider: {
              "gemini-platform": {
                npm: "@ai-sdk/openai-compatible",
                name: "Gemini platform (gpb)",
                options: {
                  baseURL: `${baseUrl}/v1`,
                  apiKey: "{env:GPB_API_KEY}",
                },
                models: {
                  "gemini-2.5-pro": { name: "Gemini 2.5 Pro" },
                  "gemini-2.5-flash": { name: "Gemini 2.5 Flash" },
                  "gemini-2.5-flash-lite": { name: "Gemini 2.5 Flash-Lite" },
                },
              },
            },
          },
          null,
          2
        ),
        envSnippet: `export GPB_API_KEY="${token}"`,
      };

    case "omo":
      return {
        harness: "omo",
        title: "OMO / Oh-My-OpenCode (OpenAI & Anthropic Loopback Router)",
        protocol: "openai",
        summary:
          "Configure OMO agent roles to use the hardened 127.0.0.1 Gemini platform bridge.",
        configPathHint: "~/.config/opencode/oh-my-opencode.json",
        snippet: JSON.stringify(
          {
            providers: {
              "gemini-platform": {
                baseURL: `${baseUrl}/v1`,
                apiKeyEnv: "GPB_API_KEY",
              },
            },
            agents: {
              orchestrator: { model: "gemini-platform/gemini-2.5-pro" },
              worker: { model: "gemini-platform/gemini-2.5-flash" },
              fast: { model: "gemini-platform/gemini-2.5-flash-lite" },
            },
          },
          null,
          2
        ),
        envSnippet: `export GPB_API_KEY="${token}"`,
      };

    case "hermes":
      return {
        harness: "hermes",
        title: "Hermes Agent (OpenAI-Compatible Endpoint)",
        protocol: "openai",
        summary:
          "Point Hermes Agent at the local loopback Gemini platform router with your GCP project.",
        configPathHint: "~/.hermes/config.yaml",
        snippet: [
          `model:`,
          `  provider: openai-compatible`,
          `  base_url: "${baseUrl}/v1"`,
          `  api_key_env: GPB_API_KEY`,
          `  default: gemini-2.5-pro`,
          `  fast: gemini-2.5-flash`,
        ].join("\n"),
        envSnippet: `export GPB_API_KEY="${token}"`,
      };

    case "cline":
      return {
        harness: "cline",
        title: "Cline VS Code Extension (OpenAI-Compatible)",
        protocol: "openai",
        summary:
          "Select 'OpenAI Compatible' API Provider in Cline settings and point Base URL to the loopback router.",
        configPathHint: "VS Code -> Cline Settings -> API Configuration",
        snippet: JSON.stringify(
          {
            apiProvider: "openai",
            openAiBaseUrl: `${baseUrl}/v1`,
            openAiApiKey: token,
            openAiModelId: "gemini-2.5-pro",
          },
          null,
          2
        ),
      };

    case "roo":
      return {
        harness: "roo",
        title: "Roo Code VS Code Extension (OpenAI-Compatible)",
        protocol: "openai",
        summary:
          "Configure Roo Code profile with OpenAI Compatible provider pointing to the local Gemini platform bridge.",
        configPathHint: "VS Code -> Roo Code -> Provider Profile",
        snippet: JSON.stringify(
          {
            apiProvider: "openai",
            openAiBaseUrl: `${baseUrl}/v1`,
            openAiApiKey: token,
            openAiModelId: "gemini-2.5-pro",
          },
          null,
          2
        ),
      };
  }
}
