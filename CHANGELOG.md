# Changelog

All notable changes to `gemini-platform-bridge` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-26

### Added
- **Live Model Garden Auto-Discovery**: Added official `v1beta1/publishers/{publisher}/models` runtime discovery (`src/catalog/discovery.ts`) wired into Pi's native `refreshModels` hook, `/gcp-setup --discover`, `gpb models --discover`, and `gpb serve --discover-models` (strictly keeping the public repo free of private/unreleased model identifiers).
- **Request Correlation (`X-Request-Id`)**: Every loopback response and error payload includes a validated client or generated `X-Request-Id` for multi-agent tracing.
- **DLP-Safe Structured JSON Logging (`--log-level` / `GPB_LOG_LEVEL`)**: Optional `silent | error | info | debug` stderr JSON logs capturing latency, status, route, and retry attempts without ever logging prompts, completions, or credentials.
- **Hardened HTTP Server Timeouts**: Explicit `headersTimeout`, `keepAliveTimeout`, and `requestTimeout` bounds on the loopback router.
- **Production Examples & OSS Governance**: Added Python (`openai`, `anthropic`) and programmatic Node.js examples, architecture diagram, enterprise MLE guidance, `CONTRIBUTING.md`, issue/PR templates, Dependabot config, and `.env.example`.

## [0.1.0] - 2026-12-26

### Added
- **Fail-Closed 3-Mode Explicit Authentication**: `adc`, `impersonate` (recommended), and `sa-key` with zero silent fallback, SHA-256 `GoogleAuth` pooling, and zero `GOOGLE_APPLICATION_CREDENTIALS` mutation.
- **Universal `127.0.0.1` Loopback Router (`gpb serve`)**:
  - OpenAI-compatible `/v1/chat/completions`, `/v1/responses`, `/v1/images/generations`, `/v1/models`
  - Anthropic Messages-compatible `/v1/messages` with `5m` / `1h` / `off` prompt cache TTL controls and Gemini translation (including `thinking`, `text`, and `tool_use` SSE streaming)
  - Gemini Developer API-compatible `/v1/models/:model:*` and `/v1beta/models/:model:*`
- **Multi-Region & Data Residency**: `global`, `us`, `eu`, `asia`, and regional `*-aiplatform.googleapis.com` endpoints with strict parsed `URL.hostname` allowlisting.
- **Native Pi Extension (`pi install npm:gemini-platform-bridge`)**: Interactive `/gcp-setup` (alias `/setup-gemini-platform`) command and flag overrides.
- **CLI Harness Generators**: `gpb setup <pi|claude-code|codex|opencode|omo|hermes|cline|roo>`, `gpb doctor`, `gpb init-sa`, and `gpb models`.
- **Reliability & Security**: Truncated exponential backoff + full jitter on HTTP `429`/`503`, parallel tool-turn merging, Gemini JSON Schema sanitization, Usage Attribution Tracking ID (`x-goog-api-client`), CSPRNG ephemeral bearer tokens (`crypto.timingSafeEqual`), DLP secret redaction, and automated confidentiality gate (`npm run check:confidentiality`).
